/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createMediaContentToken } from '../src/common/editor/storage/media-content-provenance.ts';
import { createProjectStore } from '../src/common/editor/storage.js';
import { encodeWav } from '../src/common/editor/wav.js';
import { decodePcmWithWavPack, encodePcmAdaptively, loadWavPackWasm } from '../src/common/editor/wavpack/index.js';
import { createSoundscaperProjectRuntimeSelection } from '../src/soundscaper/editor-project-runtime-selection.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { createMemoryFfmpeg } from './helpers/audio-editor-controller-fixtures.js';
import { COPY, createAudioEditorController, createMemoryEngine } from './helpers/audio-editor-controller-harness.js';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

type ControllerOptions = NonNullable<Parameters<typeof createAudioEditorController>[1]>;

const variants = [
	'transient', 'persistent', 'relinked', 'replaced generation', 'permission', 'body verification', 'started stream',
	'changed project', 'cancelled',
] as const;

for (const variant of variants) test(`Consolidate retries only the same managed body before any bytes are read (${variant})`, async context => {
	const samples = [Float32Array.of(.25, -.5, .75, .125), Float32Array.of(-.25, .375, -.625, .5)];
	const originals = samples.map(pcm => {
		const bytes = encodeWav([pcm], { sampleRate: 48_000, float: true, dither: 'none' });
		assert.ok(bytes instanceof Uint8Array);
		return new Blob([Uint8Array.from(bytes)], { type: 'audio/wav' });
	});
	const originalLocators = ['audit-first-original-00001', 'audit-second-original-00002'];
	const relinkedLocator = 'audit-second-original-00003';
	const wasm = await loadWavPackWasm(await readFile(new URL('../src/common/editor/wavpack/wavpack.wasm', import.meta.url)));
	const indexedDB = createInstrumentedIndexedDB();
	const databaseName = context.name;
	const store = createProjectStore({ indexedDB, memoryFallback: false, preferOpfs: false, databaseName,
		linkedOriginalPort: {
			load(_kind: string, id: string) { return { blob: originals[id === originalLocators[0] ? 0 : 1], locatorRevision: `${id}_revision` }; },
			release() { return true; },
		}, pcmCodec: {
			async encode(input: ArrayBuffer, options: Record<string, unknown>) { return encodePcmAdaptively(input, { ...options, runtime: wasm }); },
			async decode(input: ArrayBuffer, options: Record<string, unknown>) { return { payload: decodePcmWithWavPack(input, { ...options, runtime: wasm }) }; },
		},
	});
	const delivered: Blob[] = [];
	const topology = createSoundscaperProjectRuntimeSelection();
	const native = createSoundscaperScapeNativeRuntime();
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
	context.after(async () => { await controller.dispose(); await store.close(); });
	await controller.ready;
	const sources = ['first', 'second'].map(id => createAudioSource({ id, storageKey: id, name: `${id}.wav`,
		frameCount: 4, sampleRate: 48_000, channelCount: 1, mimeType: 'audio/wav' }));
	const clips = sources.map(({ id }, index) => createAudioClip({ id: `${id}-clip`, sourceId: id,
		durationFrames: 4, sourceDurationFrames: 4, timelineStartFrame: 100 + 50 * index }));
	const project = createSoundscaperProject({ id: 'consolidate-readback', title: 'Linked WAVs', sources, clips,
		tracks: [createAudioTrack({ id: 'track', clipIds: clips.map(clip => clip.id) })] });
	const bindings = await Promise.all(sources.map(async (source, index) => {
		await store.bindLinkedAudioOriginal(project.id, source, originalLocators[index]!, { expectedSnapshot: originals[index]! });
		const binding = await store.getLinkedOriginalBinding(project.id, source.id);
		assert.ok(binding);
		return binding;
	}));
	await store.saveProject(project);
	await controller.actions.project.openById(project.id);
	assert.equal(controller.project?.id, project.id);
	const beginMediaAssetWrite = store.beginMediaAssetWrite.bind(store);
	const loadMediaAsset = store.loadMediaAsset.bind(store);
	const getBinding = store.getLinkedOriginalBinding.bind(store);
	const unlink = store.unlinkLinkedAudioOriginal.bind(store);
	const published: string[] = [];
	const unlinked: { sourceId: string; token: string }[] = [];
	let faultCount = 0;
	let secondOpens = 0;
	let secondCommitGetCount = 0;
	let projectChanged = false;
	let relink: Promise<unknown> | undefined;
	const abort = new AbortController();
	const secondGets = (): number => indexedDB.stats.getRequests.filter(({ store: table, key }) => table === 'mediaAssets' && key === 'second').length;
	const failure = new DOMException('Managed asset verification read was interrupted.', variant === 'permission' ? 'NotAllowedError' : 'TimeoutError');
	const armReadFailure = (): void => {
		indexedDB.onNextGetForStore('mediaAssets', () => {
			faultCount += 1;
			if (faultCount === 1) {
				if (variant === 'persistent') armReadFailure();
				if (variant === 'cancelled') abort.abort();
				if (variant === 'relinked') relink = store.relinkLinkedAudioOriginal(project.id, sources[1]!, relinkedLocator,
					{ expectedBindingToken: bindings[1]!.bindingToken, expectedSnapshot: originals[1]! });
				if (variant === 'replaced generation') {
					const current = indexedDB.records(databaseName, 'mediaAssets').find((row: { sourceId: string }) => row.sourceId === 'second');
					assert.ok(current);
					indexedDB.seedRecord(databaseName, 'mediaAssets', { ...current, mediaContentToken: createMediaContentToken() });
				}
			}
			throw failure;
		});
	};
	if (variant === 'body verification') {
		const arrayBuffer = Blob.prototype.arrayBuffer;
		context.mock.method(Blob.prototype, 'arrayBuffer', async function (this: Blob) {
			if (published.includes('second') && this.size === originals[1]!.size && !faultCount) {
				faultCount += 1;
				throw failure;
			}
			return arrayBuffer.call(this);
		});
	}
	context.mock.method(store, 'getLinkedOriginalBinding', async (...args: Parameters<typeof getBinding>) => {
		await relink;
		if (variant === 'changed project' && faultCount === 1 && args[1] === 'second' && !projectChanged) {
			projectChanged = true;
			await controller.actions.project.rename('Linked WAVs edited while consolidating');
		}
		return getBinding(...args);
	});
	context.mock.method(store, 'beginMediaAssetWrite', async (...args: Parameters<typeof beginMediaAssetWrite>) => {
		const writer = await beginMediaAssetWrite(...args);
		const committed = (): void => {
			published.push(args[0]);
			if (args[0] === 'second') {
				secondCommitGetCount = secondGets();
				if (variant !== 'started stream' && variant !== 'body verification') armReadFailure();
			}
		};
		return { ...writer,
			async commit(options?: Parameters<typeof writer.commit>[0]) { const result = await writer.commit(options); committed(); return result; },
			async commitOwned(options?: Parameters<typeof writer.commitOwned>[0]) { const result = await writer.commitOwned(options); committed(); return result; },
		};
	});
	context.mock.method(store, 'unlinkLinkedAudioOriginal', async (...args: Parameters<typeof unlink>) => {
		unlinked.push({ sourceId: args[1], token: args[2] });
		return unlink(...args);
	});
	context.mock.method(store, 'loadMediaAsset', async (id: string, options: Parameters<typeof loadMediaAsset>[1]) => {
		if (id !== 'second' || !published.includes('second')) return loadMediaAsset(id, options);
		secondOpens += 1;
		const media = await loadMediaAsset(id, options);
		if (variant !== 'started stream' || !media || secondOpens !== 1) return media;
		const prefix = await media.slice(0, 8).arrayBuffer();
		return { size: media.size, slice: media.slice.bind(media), async arrayBuffer() { return media.arrayBuffer(); },
			stream() { return new ReadableStream<Uint8Array>({
				start(stream) { stream.enqueue(new Uint8Array(prefix)); },
				pull(stream) { faultCount += 1; stream.error(failure); },
			}); },
		};
	});

	const operation = controller.actions.media.consolidate({ signal: abort.signal });
	const success = variant === 'transient';
	if (variant === 'cancelled') await assert.rejects(operation, { name: 'AbortError' });
	else if (variant === 'changed project') {
		await assert.rejects(operation, /project changed/i);
		assert.equal(controller.project?.title, 'Linked WAVs edited while consolidating');
	} else {
		const result = await operation;
		assert.equal(result?.run.complete, success);
		assert.deepEqual(result?.run.sources.map(({ outcome }) => outcome), ['copied', success ? 'copied' : 'copy-failed']);
		assert.equal(result?.run.report.items.filter(({ code }) => code === 'consolidate.copy-failed').length, success ? 0 : 1);
	}
	assert.deepEqual(published, ['first', 'second']);
	assert.deepEqual(unlinked, bindings.slice(0, success ? 2 : 1).map(({ sourceId, bindingToken }) => ({ sourceId, token: bindingToken })));
	assert.equal(delivered.length, success ? 1 : 0);
	assert.equal(secondOpens, success ? 2 : 1);
	assert.equal(secondGets() - secondCommitGetCount,
		success ? 2 : variant === 'replaced generation' || variant === 'body verification' || variant === 'started stream' ? 1 : 0);
	assert.equal(faultCount, variant === 'persistent' ? 2 : 1);
	const binding = await store.getLinkedOriginalBinding(project.id, 'second');
	if (variant === 'relinked') assert.equal(binding?.locatorId, relinkedLocator);
	else assert.deepEqual(binding, success ? null : bindings[1]);
	for (const [index, source] of sources.entries()) {
		const stored = await loadMediaAsset(source.id);
		assert.deepEqual(await stored?.arrayBuffer(), await originals[index]!.arrayBuffer());
	}
	if (!success) return;
	const recipient = createProjectStore({ indexedDB: createInstrumentedIndexedDB(), memoryFallback: false, preferOpfs: false });
	context.after(async () => { await recipient.close(); });
	const archive = await native.importScapeProject(delivered[0]!, recipient);
	assert.equal(archive.readOnly, false);
	assert.deepEqual(archive.project.clips.map(({ timelineStartFrame }: { timelineStartFrame: number }) => timelineStartFrame), [100, 150]);
	assert.ok(archive.manifest.assets.every(({ encoding }: { encoding: string }) => encoding === 'audio-f32le-chunks-v1'));
	for (const [index, source] of archive.project.sources.entries()) {
		assert.deepEqual((await recipient.readSourceChunk(source.storageKey, 0))?.channels[0], samples[index]);
	}
});
