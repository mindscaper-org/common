/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { loadSourceEditorAudioWindow } from '../src/common/editor/controller/effects/internal/source-editor-audio-window.ts';
import { deferred } from './helpers/async-test-control.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const source = { id: 'source', storageKey: 'stored', frameCount: 1_000_000, channelCount: 1, sampleRate: 48_000 };

test('source zoom reads only the requested native samples and releases its storage session', async () => {
	const reads: number[] = [];
	let releases = 0;
	const store = {
		getSourceMetadata: async () => ({ chunkFrames: 4 }),
		readSourceChunk: () => { throw new Error('Expected an owned read session.'); },
		openSourceReadSession: async () => ({
			chunk: async (index: number) => { reads.push(index); return { channels: [createFixtureSamples(4, (offset) => index * 4 + offset)] }; },
			release: async () => { releases += 1; },
		}),
	};
	const result = await loadSourceEditorAudioWindow(source, { startFrame: 9, endFrame: 15 }, { store });
	assert.deepEqual(result, { sourceId: 'source', startFrame: 9, endFrame: 15, channels: [Float32Array.of(9, 10, 11, 12, 13, 14)] });
	assert.deepEqual(reads, [2, 3]);
	assert.equal(releases, 1);
});

test('source zoom clamps media bounds, rejects invalid ranges, and limits PCM allocation', async () => {
	const buffer = { length: 12, numberOfChannels: 1, sampleRate: 48_000, getChannelData: () => createFixtureSamples(12, (index) => index) };
	const result = await loadSourceEditorAudioWindow({ ...source, frameCount: 12 }, { startFrame: 9, endFrame: 12 }, { buffer });
	assert.deepEqual(result?.channels[0], Float32Array.of(9, 10, 11));
	assert.equal(await loadSourceEditorAudioWindow(source, { startFrame: 0, endFrame: source.frameCount }, {}), null);
	await assert.rejects(loadSourceEditorAudioWindow(source, { startFrame: 10, endFrame: 9 }, {}), /range/i);
	await assert.rejects(loadSourceEditorAudioWindow(source, { startFrame: 0, endFrame: Number.NaN }, {}), /range/i);
});

test('cancelled source zoom never starts a read and failed reads release their session', async () => {
	const abort = new AbortController(); abort.abort();
	await assert.rejects(loadSourceEditorAudioWindow(source, { startFrame: 0, endFrame: 5, signal: abort.signal }, {}), { name: 'AbortError' });
	let released = false;
	const store = {
		getSourceMetadata: async () => ({ chunkFrames: 4 }), readSourceChunk: () => null,
		openSourceReadSession: async () => ({ chunk: async () => { throw new Error('Read failed'); }, release: async () => { released = true; } }),
	};
	await assert.rejects(loadSourceEditorAudioWindow(source, { startFrame: 0, endFrame: 5 }, { store }), /Read failed/);
	assert.equal(released, true);
});

test('source zoom cancellation ends a pending metadata lookup before storage responds', async () => {
	const metadata = deferred<{ chunkFrames: number }>();
	const started = deferred<void>();
	const controller = new AbortController();
	const reason = new Error('Cancel the source zoom.');
	let chunkReads = 0;
	const terminal = loadSourceEditorAudioWindow(source, { startFrame: 0, endFrame: 4, signal: controller.signal }, {
		store: {
			getSourceMetadata() { started.resolve(); return metadata.promise; },
			readSourceChunk() { chunkReads += 1; return [new Float32Array(4)]; },
		},
	}).then(result => result, (error: unknown) => error);

	await started.promise;
	controller.abort(reason);
	const prompt = await Promise.race([terminal, nextTurn('still waiting for metadata')]);
	metadata.resolve({ chunkFrames: 4 });

	assert.equal(prompt, reason);
	assert.equal(await terminal, reason);
	assert.equal(chunkReads, 0);
});

test('cancelling source zoom releases a session that opens after its caller has left', async () => {
	const controller = new AbortController();
	const reason = new Error('Cancel before the source session opens.');
	const opening = deferred<void>();
	const open = deferred<void>();
	const released = deferred<void>();
	let reads = 0;
	let releases = 0;
	const terminal = loadSourceEditorAudioWindow(source, { startFrame: 0, endFrame: 4, signal: controller.signal }, {
		store: {
			getSourceMetadata: () => ({ chunkFrames: 4 }),
			readSourceChunk: () => assert.fail('Expected a private read session.'),
			async openSourceReadSession() {
				opening.resolve();
				await open.promise;
				return {
					chunk() { reads += 1; return [new Float32Array(4)]; },
					release() { releases += 1; released.resolve(); },
				};
			},
		},
	}).then(result => result, (error: unknown) => error);

	await opening.promise;
	controller.abort(reason);
	const prompt = await Promise.race([terminal, nextTurn('still waiting for the session')]);
	open.resolve();
	await released.promise;

	assert.equal(prompt, reason);
	assert.equal(await terminal, reason);
	assert.equal(reads, 0);
	assert.equal(releases, 1);
});

test('cancelling source zoom during session release preserves the cancellation reason', async () => {
	const controller = new AbortController();
	const reason = new Error('Cancel during source session release.');
	const releasing = deferred<void>();
	const release = deferred<void>();
	const terminal = loadSourceEditorAudioWindow(source, { startFrame: 0, endFrame: 4, signal: controller.signal }, {
		store: {
			getSourceMetadata: () => ({ chunkFrames: 4 }),
			readSourceChunk: () => assert.fail('Expected a private read session.'),
			openSourceReadSession: () => ({
				chunk: () => [new Float32Array(4)],
				release() { releasing.resolve(); return release.promise; },
			}),
		},
	}).then(result => result, (error: unknown) => error);

	await releasing.promise;
	controller.abort(reason);
	const prompt = await Promise.race([terminal, nextTurn('still waiting for release')]);
	release.resolve();

	assert.equal(prompt, reason);
	assert.equal(await terminal, reason);
});
