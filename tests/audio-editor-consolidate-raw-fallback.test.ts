/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { attachExternalMedia, externalMediaForSource } from '../src/common/editor/desktop-external-media.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createProjectStore } from '../src/common/editor/storage.js';
import { encodeWav } from '../src/common/editor/wav.js';
import { decodePcmWithWavPack, encodePcmAdaptively, loadWavPackWasm } from '../src/common/editor/wavpack/index.js';
import { digestBytes } from '../src/common/media/bytes.ts';
import { createSoundscaperProjectRuntimeSelection } from '../src/soundscaper/editor-project-runtime-selection.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { createMemoryFfmpeg } from './helpers/audio-editor-controller-fixtures.js';
import { COPY, createAudioEditorController, createMemoryEngine } from './helpers/audio-editor-controller-harness.js';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

type ControllerOptions = NonNullable<Parameters<typeof createAudioEditorController>[1]>;

for (const variant of ['codec only', 'later read fails', 'stage cleanup fails', 'linked cache fails'] as const) test(`Consolidate keeps verified linked media and raw PCM when its codec refuses (${variant})`, async context => {
	const linkedPcm = Float32Array.of(.25, -.5, .75, .125);
	const convertiblePcm = Float32Array.of(.5, .75, -.25, -.125);
	const rawPcm = Float32Array.of(.125, -.25, -0, -.5, .75, -.625, .5, .25);
	const bytes = encodeWav([linkedPcm], { sampleRate: 48_000, float: true, dither: 'none' });
	assert.ok(bytes instanceof Uint8Array);
	const original = new Blob([Uint8Array.from(bytes)], { type: 'audio/wav' });
	const codecRefusal = new DOMException('The optional PCM codec rejected this packet.', 'NotSupportedError');
	const readFailure = new Error('The remaining raw PCM could not be read.');
	const cleanupFailure = new Error('The failed codec stage could not be retired.');
	let linkedAvailable = true;
	const wasm = await loadWavPackWasm(await readFile(new URL('../src/common/editor/wavpack/wavpack.wasm', import.meta.url)));
	const attempts: number[] = [];
	const store = createProjectStore({ indexedDB: createInstrumentedIndexedDB(), memoryFallback: false, preferOpfs: false,
		databaseName: context.name, linkedOriginalPort: {
			load(_kind: string, id: string) { return linkedAvailable ? { blob: original, locatorRevision: `${id}_revision` } : null; },
			release() { return true; },
		}, pcmCodec: {
			async encode(input: ArrayBuffer, options: Record<string, unknown>) {
				const first = new Float32Array(input)[0]!;
				if (options.requireWavPack) attempts.push(first);
				if (variant === 'linked cache fails' && first === linkedPcm[0] && options.requireWavPack) throw codecRefusal;
				if (first === rawPcm[0] && options.requireWavPack) { linkedAvailable = false; throw codecRefusal; }
				return encodePcmAdaptively(input, { ...options, runtime: wasm });
			},
			async decode(input: ArrayBuffer, options: Record<string, unknown>) { return { payload: decodePcmWithWavPack(input, { ...options, runtime: wasm }) }; },
		} });
	const recipient = createProjectStore({ indexedDB: createInstrumentedIndexedDB(), memoryFallback: false, preferOpfs: false });
	const topology = createSoundscaperProjectRuntimeSelection();
	const native = createSoundscaperScapeNativeRuntime();
	const delivered: Blob[] = [];
	const controller = createAudioEditorController(null, { headless: true, locale: 'en', copy: COPY, store,
		projectRuntime: topology, sessionController: topology.createSessionController(), scapeProjectRuntime: native,
		engine: createMemoryEngine() as unknown as ControllerOptions['engine'],
		ffmpeg: createMemoryFfmpeg() as unknown as ControllerOptions['ffmpeg'], fileService: {
			isDesktop: true,
			prepareSave: async (request: { suggestedName: string }) => ({ mode: 'blob', fileName: request.suggestedName, target: { id: 'existing-save-destination' } }),
			saveFile: async (request: { blob: Blob; suggestedName: string }) => {
				delivered.push(request.blob); return { fileName: request.suggestedName, size: request.blob.size };
			},
		} as unknown as ControllerOptions['fileService'],
	});
	context.after(async () => { await controller.dispose(); await store.close(); await recipient.close(); });
	await controller.ready;
	store.setPcmOptimizationMode('speed');
	for (const [id, samples] of [['converted-storage', convertiblePcm], ['raw-storage', rawPcm]] as const) {
		const writer = await store.beginSourceWrite(id, { sampleRate: 48_000, channelCount: 1, chunkFrames: 4 });
		for (let offset = 0; offset < samples.length; offset += 4) await writer.write([samples.slice(offset, offset + 4)]);
		assert.equal((await writer.commit()).rawChunkCount, samples.length / 4);
	}
	const rawMetadata = await store.getSourceMetadata('raw-storage');
	const linked = attachExternalMedia(createAudioSource({ id: 'linked', storageKey: 'linked', name: 'Linked WAV',
		frameCount: 4, sampleRate: 48_000, chunkFrames: 4, channelCount: 1, mimeType: 'audio/wav' }),
	{ reference: 'audit-linked-audio', byteLength: bytes.byteLength, sha256: digestBytes(bytes) }, 'audio');
	const sources = [linked, ...[['converted', 'converted-storage', 4], ['managed', 'raw-storage', 8]].map(([id, storageKey, frameCount]) => createAudioSource({
		id, storageKey, frameCount, sampleRate: 48_000, chunkFrames: 4, channelCount: 1, mimeType: 'audio/wav',
	}))];
	const clips = sources.map(({ id, frameCount }, index) => createAudioClip({ id: `${id}-clip`, sourceId: id,
		durationFrames: frameCount, sourceDurationFrames: frameCount, timelineStartFrame: 100 + 50 * index }));
	const project = createSoundscaperProject({ id: 'consolidate-codec-refusal', title: 'Linked and managed', sources, clips,
		tracks: [createAudioTrack({ id: 'track', clipIds: clips.map(clip => clip.id) })] });
	await store.bindLinkedAudioOriginal(project.id, linked, 'consolidate_original_00001', { expectedSnapshot: original });
	await store.saveProject(project);
	await controller.actions.project.openById(project.id);
	assert.equal(controller.project?.id, project.id);
	assert.ok(externalMediaForSource(controller.project?.sources[0]));
	assert.ok(await store.getLinkedOriginalBinding(project.id, 'linked'));
	if (variant === 'later read fails') {
		const open = store.openSourceReadSession.bind(store);
		context.mock.method(store, 'openSourceReadSession', async (id: string, options: Parameters<typeof open>[1]) => {
			const input = await open(id, options);
			if (!input || id !== 'raw-storage') return input;
			return { ...input, async chunk(index: number, chunkOptions?: Parameters<typeof input.chunk>[1]) {
				if (!linkedAvailable && index === 1) throw readFailure;
				return input.chunk(index, chunkOptions);
			} };
		});
	}
	if (variant === 'stage cleanup fails') {
		const begin = store.beginSourceWrite.bind(store);
		context.mock.method(store, 'beginSourceWrite', async (id: string, metadata: Parameters<typeof begin>[1]) => {
			const current = await begin(id, metadata);
			return { ...current, async abort() {
				await current.abort();
				if (!linkedAvailable) throw cleanupFailure;
			} };
		});
	}
	const run = controller.actions.media.consolidate();
	if (variant === 'linked cache fails') {
		const result = await run;
		assert.equal(result?.run.complete, false);
		assert.ok(result?.run.report.items.some(item => item.code === 'consolidate.copy-failed'));
		assert.ok(await store.getLinkedOriginalBinding(project.id, 'linked'));
		assert.deepEqual(attempts, [.25]);
		assert.equal(delivered.length, 0);
		return;
	}
	if (variant !== 'codec only') {
		await assert.rejects(run, (error: unknown) => variant === 'later read fails'
			? error === readFailure : error instanceof AggregateError && error.errors.includes(cleanupFailure));
		assert.equal(delivered.length, 0);
		assert.equal(controller.project?.sources[1]?.storageKey, 'converted-storage');
		assert.ok(!(await store.listSources()).some(source => String(source.id).startsWith('consolidated-audio-')));
		return;
	}
	const result = await run;
	assert.equal(result?.run.complete, true);
	assert.equal(delivered.length, 1);
	assert.deepEqual(attempts, [.25, .5, .125]);
	assert.equal(await store.getLinkedOriginalBinding(project.id, 'linked'), null);
	assert.deepEqual(new Uint8Array(await (await store.loadMediaAsset('linked'))!.arrayBuffer()), new Uint8Array(await original.arrayBuffer()));
	assert.equal(externalMediaForSource(controller.project?.sources[0]), null);
	const convertedKey = controller.project?.sources[1]?.storageKey;
	assert.equal(typeof convertedKey, 'string');
	assert.notEqual(convertedKey, 'converted-storage');
	assert.equal((await store.getSourceMetadata(String(convertedKey)))?.wavpackChunkCount, 1);
	assert.equal((await store.getSourceMetadata('converted-storage'))?.rawChunkCount, 1);
	assert.equal(controller.project?.sources[2]?.storageKey, 'raw-storage');
	assert.equal((await store.getSourceMetadata('raw-storage'))?.sourceToken, rawMetadata?.sourceToken);
	assert.match(controller.getSnapshot().status.message, /Media consolidated/u);
	assert.deepEqual(result?.run.report.items.map(({ code, disposition }) => [code, disposition]), [
		['consolidate.copied', 'converted'], ['consolidate.pcm-wavpack', 'converted'], ['consolidate.pcm-retained', 'preserved'],
	]);
	const reopened = await native.importScapeProject(delivered[0]!, recipient);
	assert.equal(reopened.readOnly, false);
	assert.ok(reopened.manifest.assets.every((asset: { encoding: string }) => asset.encoding === 'audio-f32le-chunks-v1'));
	assert.deepEqual(reopened.project.clips.map((clip: { timelineStartFrame: number }) => clip.timelineStartFrame), [100, 150, 200]);
	for (const [index, samples] of [linkedPcm, convertiblePcm, rawPcm].entries()) {
		const source = reopened.project.sources[index]!;
		assert.equal(await recipient.getLinkedOriginalBinding(reopened.project.id, source.id), null);
		const actual = [];
		for await (const chunk of recipient.readSourceChunks(source.storageKey)) actual.push(...new Uint32Array(chunk.channels[0].buffer));
		assert.deepEqual(actual, [...new Uint32Array(samples.buffer)]);
	}
});
