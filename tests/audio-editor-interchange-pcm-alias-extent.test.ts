/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isUnboundInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { AUDIO_EDITOR_PCM_CHUNK_FRAMES } from '../src/common/editor/pcm-chunks.js';
import { encodeWav } from '../src/common/editor/wav.js';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { deferred } from './helpers/async-test-control.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const sampleRate = 48_000;
const shortFrames = 70_000;
const fullFrames = 100_000;
const left = createFixtureSamples(fullFrames, (frame) => (frame % 23 - 7) / 64);
const right = createFixtureSamples(fullFrames, (frame) => (frame % 37 + 3) / 64);
const other = createFixtureSamples(fullFrames, (frame) => -(frame % 19 + 3) / 32);
const exactName = 'voice.wav';
const aliasName = 'Complete.wav';

function adl() {
	return new File([`<ADL><VERSION>(VER_ADL_VERSION) 01.01.00</VERSION><PROJECT>(PROJ_TITLE) "Known original"</PROJECT>
		<SEQUENCE>(SEQ_SAMPLE_RATE) S48000 (SEQ_FRAME_RATE) 25 (SEQ_DEST_START) 00.00.00.00/0000</SEQUENCE>
		<SOURCE_INDEX>(Index) 1 (F) "URL:file:voice.wav" "source" 00.00.00.00/0000 00.00.02.02/0160 "Complete.wav" N</SOURCE_INDEX>
		<EVENT_LIST>(Entry) 1 (Cut) I 1 2 1 00.00.00.12/0960 00.00.00.06/0480 00.00.01.18/1440 R
		(Rem) NAME "Phrase"</EVENT_LIST></ADL>`], 'Known original.adl');
}

class ObservedWav extends File {
	readonly payloadReads: number[] = [];
	constructor(name: string, planes: readonly Float32Array[], rate = sampleRate, readonly beforePayload?: () => Promise<void>) {
		super([Uint8Array.from(encodeWav(planes, { sampleRate: rate, float: true }))], name, { type: 'audio/wav' });
	}
	override slice(start = 0, end = this.size, type = ''): Blob {
		const actual = super.slice(start, end, type);
		if (actual.size <= 1_024) return actual;
		this.payloadReads.push(actual.size);
		const beforePayload = this.beforePayload;
		if (!beforePayload) return actual;
		return new class extends Blob {
			constructor() { super([actual]); }
			override async arrayBuffer() {
				await beforePayload();
				return super.arrayBuffer();
			}
		}();
	}

	override arrayBuffer(): Promise<ArrayBuffer> { return assert.fail('Read the WAV in bounded slices.'); }
}

const exact = () => new ObservedWav(exactName, [left.subarray(0, shortFrames), right.subarray(0, shortFrames)]);
const alias = () => new ObservedWav(aliasName, [other, right]);

function projectOf(controller: { readonly project?: unknown }) {
	const { project } = controller;
	assert.ok(validateSoundscaperProject(project));
	return project;
}

test('ordinary ADL File Import stages only a complete authored alias with the same full selected PCM prefix', async context => {
	const { controller, store } = await controllerSession(context);
	const writes = context.mock.method(store, 'beginSourceWrite');
	const prefix = exact();
	const complete = alias();
	await controller.actions.project.importFiles([adl(), prefix, complete], { destination: 'timeline' });
	const project = projectOf(controller);
	const [clip] = project.clips;
	const [source] = project.sources;
	assert.ok(project.clips.length === 1 && project.sources.length === 1 && clip?.kind === 'audio' && source?.kind === 'audio');
	assert.deepEqual([clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames, clip.sourceDurationFrames], [12_000, 24_000, 72_000, 72_000]);
	assert.deepEqual([source.name, source.sampleRate, source.channelCount, source.frameCount], [aliasName, sampleRate, 1, fullFrames]);
	assert.equal(writes.mock.callCount(), 1);
	const [plane] = await readCustodyPcm(store, source);
	assert.equal(plane?.length, right.length);
	assert.equal(plane?.findIndex((value, frame) => !Object.is(value, right[frame])), -1);
	assert.equal(prefix.payloadReads.reduce((sum, size) => sum + size, 0), shortFrames * 2 * Float32Array.BYTES_PER_ELEMENT);
	assert.ok(prefix.payloadReads.length >= 2 && complete.payloadReads.length >= 2);
	for (const size of [...prefix.payloadReads, ...complete.payloadReads]) assert.ok(size <= AUDIO_EDITOR_PCM_CHUNK_FRAMES * 2 * Float32Array.BYTES_PER_ELEMENT);
});

const changed = new Float32Array(right);
changed[shortFrames - 1] = -.375;
for (const [label, candidate] of [
	['a different final prefix sample', () => new ObservedWav(aliasName, [left, changed])],
	['a different native clock', () => new ObservedWav(aliasName, [left, right], 44_100)],
	['a different physical layout', () => new ObservedWav(aliasName, [left, right, other])],
	['an unrelated selected filename', () => new ObservedWav('Other recording.wav', [left, right])],
	['an alias still short of the last cut', () => new ObservedWav(aliasName, [left.subarray(0, 95_999), right.subarray(0, 95_999)])],
] as const) test(`ADL retains the exact companion when the other file has ${label}`, async context => {
	const { controller, store } = await controllerSession(context);
	const writes = context.mock.method(store, 'beginSourceWrite');
	const alternate = candidate();
	await controller.actions.project.openInterchange(adl(), { mediaFiles: [exact(), alternate] });
	const project = projectOf(controller);
	const [decoded, offline] = project.sources;
	assert.ok(decoded?.kind === 'audio' && isUnboundInterchangeAudioSource(offline));
	assert.deepEqual([decoded.name, decoded.channelCount, decoded.frameCount], [exactName, 1, shortFrames]);
	assert.equal(project.clips.length, 2);
	assert.equal(writes.mock.callCount(), 1);
	const [plane] = await readCustodyPcm(store, decoded);
	assert.equal(plane?.length, shortFrames);
	assert.equal(plane?.findIndex((value, frame) => !Object.is(value, right[frame])), -1);
	if (label === 'a different final prefix sample') assert.ok(alternate.payloadReads.length >= 2);
	else assert.deepEqual(alternate.payloadReads, []);
});

test('ADL retains a usable exact prefix when the authored alias becomes unreadable during verification', async context => {
	const { controller, store } = await controllerSession(context);
	const writes = context.mock.method(store, 'beginSourceWrite');
	const unreadable = new ObservedWav(aliasName, [left, right], sampleRate, async () => {
		throw new DOMException('The audio could no longer be read.', 'NotReadableError');
	});
	await controller.actions.project.openInterchange(adl(), { mediaFiles: [exact(), unreadable] });
	const [decoded, offline] = projectOf(controller).sources;
	assert.ok(decoded?.kind === 'audio' && isUnboundInterchangeAudioSource(offline));
	assert.equal(decoded.name, exactName);
	assert.equal(decoded.frameCount, shortFrames);
	assert.equal(unreadable.payloadReads.length, 1);
	assert.equal(writes.mock.callCount(), 1);
});

test('ADL does not read a longer alias if the exact body already covers the final cut', async context => {
	const { controller, store } = await controllerSession(context);
	const writes = context.mock.method(store, 'beginSourceWrite');
	const alternate = alias();
	const enough = new ObservedWav(exactName, [left.subarray(0, 96_000), right.subarray(0, 96_000)]);
	await controller.actions.project.openInterchange(adl(), { mediaFiles: [enough, alternate] });
	const project = projectOf(controller);
	const [source] = project.sources;
	assert.ok(project.clips.length === 1 && source?.kind === 'audio' && project.sources.length === 1);
	assert.deepEqual([source.name, source.frameCount], [exactName, 96_000]);
	assert.deepEqual(alternate.payloadReads, []);
	assert.equal(writes.mock.callCount(), 1);
});

test('File New during bounded ADL alias proof retires the import before any source writes', async context => {
	const { controller, store } = await controllerSession(context);
	const writes = context.mock.method(store, 'beginSourceWrite');
	const started = deferred<void>();
	const release = deferred<void>();
	const held = new ObservedWav(aliasName, [left, right], sampleRate, async () => {
		started.resolve();
		await release.promise;
	});
	const opening = controller.actions.project.openInterchange(adl(), { mediaFiles: [exact(), held] });
	const outcome = opening.then(() => null, (error: unknown) => error);
	try {
		await Promise.race([started.promise, outcome.then(() => assert.fail('The selected alias was never checked.'))]);
		assert.equal(writes.mock.callCount(), 0);
		const active = await controller.actions.project.create({ title: 'New project owns the workspace' });
		assert.match(String(await outcome), /AbortError/u);
		assert.equal(controller.project?.id, active);
		assert.equal(controller.project?.sources.length, 0);
		assert.equal(writes.mock.callCount(), 0);
	} finally {
		release.resolve();
		await outcome;
	}
});
