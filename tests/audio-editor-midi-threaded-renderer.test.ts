/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { MidiDemandSource } from '../src/common/editor/engine/midi-demand-source.ts';
import { registerMidiInstrumentProvider } from '../src/common/editor/engine/midi-audio-renderer.ts';
import { openThreadedMidiRenderer, type MidiRenderWorkerPort } from '../src/common/editor/engine/midi-threaded-renderer.ts';
import type { MidiRenderWorkerRequest } from '../src/common/editor/engine/midi-render-worker.ts';
import type { MidiClipData } from '../src/common/editor/midi-model.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const score: MidiClipData = { version: 1, notes: [] };

class MidiTestWorker implements MidiRenderWorkerPort {
	readonly listeners = new Map<string, (event: MessageEvent) => void>();
	readonly requests: MidiRenderWorkerRequest[] = [];
	terminations = 0;

	constructor(readonly onPost?: (worker: MidiTestWorker, request: MidiRenderWorkerRequest) => void) {}

	postMessage(request: MidiRenderWorkerRequest): void {
		this.requests.push(request);
		this.onPost?.(this, request);
	}

	addEventListener(type: string, listener: (event: MessageEvent) => void): void {
		this.listeners.set(type, listener);
	}

	emit(type: string, data?: unknown): void { this.listeners.get(type)?.(new MessageEvent(type, { data })); }
	terminate(): void { this.terminations++; }
}

test('a MIDI worker can return a valid result after an unrelated or malformed message', async t => {
	const worker = new MidiTestWorker();
	const opening = openThreadedMidiRenderer(score, 'triangle', 48_000, () => worker);
	const id = worker.requests[0]!.id;
	let unsolicitedFailure: unknown;
	try {
		worker.emit('message', null);
		worker.emit('message', { id: 'expired', channelCount: 0 });
	} catch (error) { unsolicitedFailure = error; }
	worker.emit('message', { id, channelCount: 1 });
	const renderer = await opening;
	t.after(() => renderer.close());
	assert.equal(unsolicitedFailure, undefined);
	assert.equal(renderer.channelCount, 1);
});

test('an invalid reply for a live MIDI request retires its worker once', async () => {
	const worker = new MidiTestWorker();
	const opening = openThreadedMidiRenderer(score, 'triangle', 48_000, () => worker);
	const outcome = assert.rejects(opening, { code: 'WORKER_PROTOCOL_FAILURE' });
	worker.emit('message', { id: worker.requests[0]!.id, channelCount: 0 });
	await outcome;
	worker.emit('error');
	worker.emit('messageerror');
	assert.equal(worker.terminations, 1);
});

test('native performance preparation refuses inconsistent worker event buffers', async () => {
	const worker = new MidiTestWorker();
	const opening = openThreadedMidiRenderer(score, {
		kind: 'native', format: 'vst3', stablePluginId: 'native', name: 'Test instrument',
		binarySha256: 'ab'.repeat(32), state: '',
	}, 48_000, () => worker);
	const outcome = assert.rejects(opening, { code: 'WORKER_PROTOCOL_FAILURE' });
	worker.emit('message', { id: worker.requests[0]!.id,
		timeline: { frames: new Float64Array(), messages: new Uint32Array(),
			ports: [{ frames: new Float64Array(1), messages: new Uint32Array() }] } });
	await outcome;
	assert.equal(worker.terminations, 1);
});

test('a failed native MIDI reopen leaves the next read free to prepare its own instrument', async t => {
	let opened = 0;
	const closed: number[] = [];
	const unregister = registerMidiInstrumentProvider(async () => {
		const attempt = ++opened;
		if (attempt === 2) throw new Error('Temporary native instrument start failure.');
		let position = 0;
		return { channelCount: 1, latencyFrames: 0,
			async process(frames) {
				assert.equal(closed.includes(attempt), false);
				return [createFixtureSamples(frames, () => ++position)];
			},
			async close() { closed.push(attempt); },
		};
	});
	t.after(unregister);
	const worker = new MidiTestWorker((port, request) => {
		port.emit('message', { id: request.id, timeline: { frames: new Float64Array(), messages: new Uint32Array() } });
	});
	const renderer = await openThreadedMidiRenderer(score, {
		kind: 'native', format: 'vst3', stablePluginId: 'native', name: 'Test instrument',
		binarySha256: 'ab'.repeat(32), state: '',
	}, 48_000, () => worker);
	t.after(() => renderer.close());
	assert.deepEqual((await renderer.render(0, 4))[0], Float32Array.of(1, 2, 3, 4));
	await assert.rejects(renderer.render(1, 2), /Temporary native instrument start failure/u);
	assert.deepEqual((await renderer.render(4, 2))[0], Float32Array.of(5, 6));
	await renderer.close();
	await renderer.close();
	assert.deepEqual(closed, [1, 3]);
});

test('MIDI demand rendering replaces a failed worker and retries the same window without clearing cached PCM', async t => {
	const workers: MidiTestWorker[] = [];
	const source = new MidiDemandSource({ frameCount: 8, channelCount: 1, chunkFrames: 4 }, () =>
		openThreadedMidiRenderer(score, 'triangle', 48_000, () => {
			const index = workers.length;
			const worker = new MidiTestWorker((port, request) => {
				if (request.start === undefined) port.emit('message', { id: request.id, channelCount: 1 });
				else if (request.start === 4 && index === 0) port.emit('messageerror');
				else port.emit('message', { id: request.id, channels: [new Float32Array(request.frames!).fill(index ? 0.5 : 0.25)] });
			});
			workers.push(worker);
			return worker;
		}));
	t.after(() => source.close());
	assert.deepEqual((await source.chunk(0)).channels, [new Float32Array(4).fill(0.25)]);
	assert.deepEqual((await source.chunk(1)).channels, [new Float32Array(4).fill(0.5)]);
	assert.deepEqual((await source.chunk(0)).channels, [new Float32Array(4).fill(0.25)]);
	assert.deepEqual(workers.map(worker => worker.requests.flatMap(request => request.start === undefined ? [] : [[request.start, request.frames]])),
		[[[0, 4], [4, 4]], [[4, 4]]]);
	assert.equal(workers[0]!.terminations, 1);
});

test('a second MIDI worker failure ends the read and a later read reopens cleanly', async t => {
	let opened = 0;
	const source = new MidiDemandSource({ frameCount: 4, channelCount: 1, chunkFrames: 4 }, () =>
		openThreadedMidiRenderer(score, 'triangle', 48_000, () => {
			const index = opened++;
			return new MidiTestWorker((port, request) => {
				if (request.start === undefined) port.emit('message', { id: request.id, channelCount: 1 });
				else if (index < 2) port.emit('error');
				else port.emit('message', { id: request.id, channels: [new Float32Array(4).fill(0.25)] });
			});
		}));
	t.after(() => source.close());
	await assert.rejects(source.chunk(0), { code: 'WORKER_PROTOCOL_FAILURE' });
	assert.equal(opened, 2);
	assert.equal(source.cachedBytes, 0);
	assert.deepEqual((await source.chunk(0)).channels, [new Float32Array(4).fill(0.25)]);
	assert.equal(opened, 3);
});

test('a MIDI worker that stops between reads can be replaced when the next chunk is needed', async t => {
	const workers: MidiTestWorker[] = [];
	const source = new MidiDemandSource({ frameCount: 8, channelCount: 1, chunkFrames: 4 }, () =>
		openThreadedMidiRenderer(score, 'triangle', 48_000, () => {
			const worker = new MidiTestWorker((port, request) => {
				if (request.start === undefined) port.emit('message', { id: request.id, channelCount: 1 });
				else port.emit('message', { id: request.id, channels: [new Float32Array(request.frames!).fill(0.25)] });
			});
			workers.push(worker);
			return worker;
		}));
	t.after(() => source.close());
	await source.chunk(0);
	workers[0]!.emit('error');
	assert.deepEqual((await source.chunk(1)).channels, [new Float32Array(4).fill(0.25)]);
	assert.equal(workers.length, 2);
	assert.equal(workers[0]!.terminations, 1);
});

test('an aborted MIDI read does not start a replacement worker', async () => {
	const abort = new AbortController();
	let opened = 0;
	const source = new MidiDemandSource({ frameCount: 4, channelCount: 1, chunkFrames: 4 }, () =>
		openThreadedMidiRenderer(score, 'triangle', 48_000, () => {
			opened++;
			return new MidiTestWorker((port, request) => {
				if (request.start === undefined) port.emit('message', { id: request.id, channelCount: 1 });
				else {
					abort.abort();
					port.emit('messageerror');
				}
			});
		}));
	await assert.rejects(source.chunk(0, abort.signal), { name: 'AbortError' });
	await source.close();
	assert.equal(opened, 1);
});
