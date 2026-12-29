/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createAudioClip } from '../src/common/editor/project-media-factory.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { createMemoryFfmpeg, waitFor } from './helpers/audio-editor-controller-fixtures.js';
import { createMemoryEngine } from './helpers/audio-editor-controller-harness.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { deferred } from './helpers/async-test-control.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const sourceRate = 44_100;
const sourceFrames = 150_000;
const retainedStart = 32_000;
const retainedEnd = 112_050;

for (const withVideoLease of [false, true]) {
	test(`File Project management trims real stereo PCM ${withVideoLease ? 'without using the video lease' : 'without a video host'}`, async context => {
		const { controller, store, project, source, input, engineFrames } = await managedProject(context, withVideoLease);
		const undoBefore = controller.getSnapshot().history.undoEntries.length;
		const result = await controller.actions.media.trim();
		assert.ok(result, 'the audio document should have a trim operation');
		assert.equal(result.run.sources[0]?.outcome, 'trimmed', JSON.stringify(result.report.items));
		assert.equal(result.run.discardedFrames, sourceFrames - (retainedEnd - retainedStart));
		const rewritten = controller.project;
		assert.ok(rewritten);
		const replacement = rewritten.sources[0];
		assert.ok(replacement?.kind === 'audio');
		assert.equal(replacement.id, source.id);
		assert.notEqual(replacement.storageKey, source.storageKey);
		assert.equal(replacement.sampleRate, sourceRate);
		assert.equal(replacement.channelCount, 2);
		assert.equal(replacement.frameCount, retainedEnd - retainedStart);
		assert.equal(rewritten.clips[0]?.timelineStartFrame, 48_000);
		assert.equal(rewritten.clips[0]?.sourceStartFrame, 0);
		assert.equal(rewritten.clips[0]?.sourceDurationFrames, 66_150);
		assert.equal(rewritten.projectBin.clips[0]?.sourceStartFrame, 58_000);
		assert.equal(rewritten.projectBin.clips[0]?.sourceDurationFrames, 22_050);
		assert.equal(controller.getSnapshot().history.undoEntries.length, undoBefore + 1);
		let nextFrame = retainedStart;
		for await (const chunk of store.readSourceChunks(replacement.storageKey)) {
			for (const [channel, output] of chunk.channels.entries()) {
				assert.deepEqual(output, input[channel]?.subarray(nextFrame, nextFrame + chunk.frames));
			}
			nextFrame += chunk.frames;
		}
		assert.equal(nextFrame, retainedEnd);
		await waitFor(() => engineFrames.some(entry => entry.storageKey === replacement.storageKey));
		const engineCopy = engineFrames.find(entry => entry.storageKey === replacement.storageKey);
		assert.equal(engineCopy?.firstSample, input[0]?.[retainedStart], 'live playback must read frame zero from the new generation');
		await controller.actions.project.flush();
		const saved = await store.loadProject(project.id);
		assert.ok(saved);
		if (!withVideoLease) {
			const runtime = createSoundscaperScapeNativeRuntime();
			assert.ok(validateSoundscaperProject(saved));
			assert.equal(saved.sources[0]?.storageKey, replacement.storageKey);
			const archive = await runtime.exportScapeProject(saved, store);
			assert.ok(archive.blob);
			const recipient = await controllerSession(context);
			const restored = await runtime.importScapeProject(archive.blob, recipient.store);
			assert.equal(restored.readOnly, false);
			const portable: unknown = restored.project;
			assert.ok(validateSoundscaperProject(portable));
			const audio = portable.sources[0];
			assert.ok(audio?.kind === 'audio');
			assert.equal(audio.contentSha256, replacement.contentSha256);
			assert.deepEqual(await readCustodyPcm(recipient.store, audio), input.map(lane => lane.subarray(retainedStart, retainedEnd)));
			assert.equal(portable.clips[0]?.sourceStartFrame, 0);
			assert.equal(portable.projectBin.clips[0]?.sourceStartFrame, 58_000);
		}
		controller.actions.edit.undo();
		assert.equal(controller.project?.sources[0]?.storageKey, source.storageKey);
		assert.equal(controller.project?.clips[0]?.sourceStartFrame, retainedStart);
		assert.equal(controller.project?.projectBin.clips[0]?.sourceStartFrame, 90_000);
		assert.equal((await store.getSourceMetadata(source.storageKey))?.frameCount, sourceFrames);
		await waitFor(() => engineFrames.at(-1)?.storageKey === source.storageKey);
		assert.equal(engineFrames.at(-1)?.firstSample, input[0]?.[0], 'Undo must serve the original generation again');
		controller.actions.edit.redo();
		await controller.actions.project.flush();
		await controller.actions.project.create({ title: 'Separate project' });
		await controller.actions.project.openById(project.id);
		assert.equal(controller.project?.sources[0]?.storageKey, replacement.storageKey);
		assert.equal(controller.project?.projectBin.clips[0]?.sourceStartFrame, 58_000);
	});
}

test('a project switch after PCM staging retires only the unbound trim candidate', async context => {
	const { controller, store, source } = await managedProject(context);
	const staged = deferred<string>();
	const resume = deferred<void>();
	const beginWrite = store.beginSourceWrite.bind(store);
	context.mock.method(store, 'beginSourceWrite', async (key: string, metadata: Parameters<typeof beginWrite>[1]) => {
		const writer = await beginWrite(key, metadata);
		const commit = writer.commit.bind(writer);
		return { ...writer, async commit(...args: Parameters<typeof commit>) {
			const receipt = await commit(...args);
			staged.resolve(key);
			await resume.promise;
			return receipt;
		} };
	});
	const result = controller.actions.media.trim();
	const rejected = assert.rejects(result, /changed|superseded/u);
	const key = await staged.promise;
	try {
		assert.ok(await store.getSourceMetadata(key));
		const replacement = await controller.actions.project.create({ title: 'Separate project while trimming' });
		assert.equal(controller.project?.id, replacement);
	} finally { resume.resolve(); }
	await rejected;
	assert.equal(await store.getSourceMetadata(key), null);
	assert.equal((await store.getSourceMetadata(source.storageKey))?.frameCount, sourceFrames);
	assert.equal(controller.project?.title, 'Separate project while trimming');
	assert.equal(controller.project?.clips.length, 0);
});

test('ordinary Trim Media leaves a linked original and its coincident managed cache intact', async context => {
	const { controller, store, project, source } = await managedProject(context);
	const binding = store.getLinkedOriginalBinding.bind(store);
	const writes = context.mock.method(store, 'beginSourceWrite', () => assert.fail('linked PCM must not be rewritten'));
	context.mock.method(store, 'getLinkedOriginalBinding', async (projectId: string, sourceId: string) => {
		return projectId === project.id && sourceId === source.id ? { kind: 'audio' } : await binding(projectId, sourceId);
	});
	const result = await controller.actions.media.trim();
	assert.equal(result?.run.sources[0]?.outcome, 'linked-original-refused');
	assert.equal(writes.mock.callCount(), 0);
	assert.equal(controller.project?.sources[0]?.storageKey, source.storageKey);
	assert.equal((await store.getSourceMetadata(source.storageKey))?.frameCount, sourceFrames);
});

test('ordinary Trim Media retains a speed-mapped source whole', async context => {
	const { controller, store, project, source } = await managedProject(context);
	const clip = project.clips[0];
	assert.ok(clip?.kind === 'audio');
	const retimed = createSoundscaperProject({ ...project, id: 'retimed-trim-project',
		clips: [createAudioClip({ ...clip, speedRatio: 2, durationFrames: 36_000 })] });
	await store.saveProject(retimed);
	await controller.actions.project.open(retimed);
	const writes = context.mock.method(store, 'beginSourceWrite', () => assert.fail('retime needs a different trim proof'));
	const result = await controller.actions.media.trim();
	assert.equal(result?.run.sources[0]?.outcome, 'unsupported-media');
	assert.equal(writes.mock.callCount(), 0);
	assert.equal(controller.project?.sources[0]?.storageKey, source.storageKey);
});

test('Trim from a real Scape copy with smaller valid PCM chunks', async context => {
	const { store, project, source, input } = await managedProject(context);
	const chunkFrames = 16_384;
	const key = 'verified-small-chunk-audio';
	const writer = await store.beginSourceWrite(key, { sampleRate: sourceRate, channelCount: 2, chunkFrames });
	for (let offset = 0; offset < sourceFrames; offset += chunkFrames) {
		await writer.write(input.map(lane => lane.subarray(offset, Math.min(offset + chunkFrames, sourceFrames))));
	}
	await writer.commit();
	const variant = createSoundscaperProject({ ...project, id: 'small-chunk-trim', sources: [{
		...source, storageKey: key, chunkFrames,
	}] });
	const native = createSoundscaperScapeNativeRuntime();
	const file = await native.exportScapeProject(variant, store);
	assert.ok(file.blob);
	const recipient = await controllerSession(context);
	const reopened = await native.importScapeProject(file.blob, recipient.store);
	assert.ok(validateSoundscaperProject(reopened.project));
	const { controller } = recipient;
	await controller.actions.project.open(reopened.project);
	const imported = controller.project?.sources[0];
	assert.ok(imported?.kind === 'audio');
	assert.equal(imported.chunkFrames, chunkFrames);
	assert.deepEqual(await readCustodyPcm(recipient.store, imported), input);
	const result = await controller.actions.media.trim();
	assert.equal(result?.run.sources[0]?.outcome, 'trimmed');
	const trimmed = controller.project?.sources[0];
	assert.ok(trimmed?.kind === 'audio');
	assert.equal(trimmed.chunkFrames, chunkFrames);
	assert.deepEqual(await readCustodyPcm(recipient.store, trimmed), input.map(lane => lane.subarray(retainedStart, retainedEnd)));
});

async function managedProject(context: TestContext, withVideoLease = false) {
	const memory = createMemoryFfmpeg();
	const ffmpeg = withVideoLease ? { ...memory,
		async runTrimMediaOperation(): Promise<never> { assert.fail('PCM should use the existing source store'); },
	} : memory;
	type Options = NonNullable<Parameters<typeof controllerSession>[1]>;
	const engineFrames: { storageKey: string; firstSample: number | undefined }[] = [];
	const engine = { ...createMemoryEngine(),
		async applyProject(project: ReturnType<typeof createSoundscaperProject>,
			buffers: ReadonlyMap<string, AudioBuffer>,
			options: Readonly<{ chunkSources: ReadonlyMap<string, {
				readStorageChunk(index: number): Promise<{ channels: readonly Float32Array[] }>;
			}> }>) {
			const source = project.sources[0];
			if (!source) return;
			const provider = options.chunkSources.get(source.id);
			const buffer = buffers.get(source.id);
			const sample = provider ? (await provider.readStorageChunk(0)).channels[0]?.[0] : buffer?.getChannelData(0)[0];
			engineFrames.push({ storageKey: source.storageKey, firstSample: sample });
		},
	};
	const { controller, store } = await controllerSession(context, { ffmpeg: ffmpeg as unknown as Options['ffmpeg'],
		engine: engine as unknown as Options['engine'] });
	const input = [createFixtureSamples(sourceFrames, (frame) => Math.sin(frame / 31) * .5),
		createFixtureSamples(sourceFrames, (frame) => Math.cos(frame / 19) * .25)];
	await controller.actions.project.importFiles([new File([
		Uint8Array.from(encodeWav(input, { float: true, sampleRate: sourceRate })),
	], 'Concert.wav', { type: 'audio/wav' })], { destination: 'timeline' });
	const imported = controller.project;
	assert.ok(imported);
	const source = imported.sources[0];
	assert.ok(source?.kind === 'audio');
	assert.equal(source.frameCount, sourceFrames);
	assert.equal(source.sampleRate, sourceRate);
	const originalClip = imported.clips[0];
	assert.ok(originalClip?.kind === 'audio');
	const timeline = createAudioClip({ ...originalClip, timelineStartFrame: 48_000, durationFrames: 72_000,
		sourceStartFrame: retainedStart, sourceDurationFrames: 66_150 });
	const bin = createAudioClip({ ...originalClip, id: 'alternate-excerpt', timelineStartFrame: 0, durationFrames: 24_000,
		sourceStartFrame: 90_000, sourceDurationFrames: 22_050 });
	const project = createSoundscaperProject({ ...imported, id: 'managed-trim-fixture', clips: [timeline], projectBin: { clips: [bin] } });
	await store.saveProject(project);
	await controller.actions.project.open(project);
	return { controller, store, project, source, input, engineFrames };
}
