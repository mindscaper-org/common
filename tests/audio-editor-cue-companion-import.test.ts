/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { CueImportDestination } from '../src/common/editor/cue-import.ts';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { importWorkspaceRoutedFiles } from '../src/common/editor/ui/workspace/import-workspace-routed-files.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { deferred } from './helpers/async-test-control.ts';

const sheet = `TITLE "Two disc fixture"
FILE "Disc A.wav" WAVE
  TRACK 01 AUDIO
    TITLE "Opening"
    INDEX 01 00:00:15
FILE "Disc B.wav" WAVE
  TRACK 02 AUDIO
    TITLE "Answer"
    INDEX 01 00:00:30
`;
const relativeSheet = sheet.replace('Disc A.wav', './CD one/Disc A.wav').replace('Disc B.wav', 'CD two\\audio\\Disc B.wav');


const audio = (name: string, sampleRate: number, frames: number, value = 0) => new File([
		Uint8Array.from(encodeWav([new Float32Array(frames).fill(value)], { sampleRate, float: true })),
], name, { type: 'audio/wav' });

function fixture(text = sheet) {
	return {
		cue: new File([text], 'Album.cue', { type: 'application/x-cue' }),
		first: audio('Disc A.wav', 44_100, 55_125, .125),
		second: audio('Disc B.wav', 32_000, 24_000, -.25),
	};
}

test('mixed-rate CUE starts round shared exact boundaries and keep interior markers inside their clips', async context => {
	const { controller } = await controllerSession(context);
	const text = `${sheet}FILE "Disc C.wav" WAVE\nTRACK 03 AUDIO\n TITLE "Third"\n INDEX 01 00:00:00\nTRACK 04 AUDIO\n TITLE "Last sample"\n INDEX 01 00:00:01\n`;
	const cue = new File([text], 'Uneven discs.cue', { type: 'application/x-cue' });
	await importSelected(controller, [cue, audio('Disc A.wav', 44_100, 44_107), audio('Disc B.wav', 32_000, 16_001),
		audio('Disc C.wav', 192_000, 2_561)], 'markers');
	assert.ok(controller.project);
	const project = projectForRuntimeConsumers(controller.project);
	assert.deepEqual(project.clips.map(clip => [clip.timelineStartFrame, clip.durationFrames]), [[0, 48_008], [48_008, 24_001], [72_009, 640]]);
	assert.deepEqual(project.timelineAnnotations?.map(marker => marker.timelineStartFrame), [9_600, 67_208, 72_009, 72_648]);
});

test('a positive CUE audio segment that collapses on the sample grid cannot publish a phantom sample', async context => {
	const { controller } = await controllerSession(context);
	const { cue, first } = fixture(sheet.replace('00:00:30', '00:00:00'));
	await assert.rejects(() => importSelected(controller, [cue, first, audio('Disc B.wav', 192_000, 1)], 'markers'), { code: 'CUE_PROGRAM_CLOCK' });
	assert.equal(controller.project?.clips.length, 0);
	assert.equal(controller.project?.timelineAnnotations.length, 0);
});

function importSelected(controller: Awaited<ReturnType<typeof controllerSession>>['controller'], files: readonly File[], destination: CueImportDestination | null) {
	return importWorkspaceRoutedFiles({
		controller, files, importOptions: { destination: 'timeline' }, projectBinVisible: false,
		openProjectFile() { assert.fail('CUE File Import must not replace the current project'); },
		requestCueImport(file, program) {
			if (destination === null) return null;
			return program ? controller.actions.project.importCueProgram(program, destination)
				: controller.actions.labels.importCueFile(file, destination);
		},
	});
}

for (const [location, text] of [['plain', sheet], ['portable relative', relativeSheet]] as const)
for (const destination of ['markers', 'labels'] as const) test(`selected CUE WAVs with ${location} names form one program with exact ${destination}`, async context => {
	const { controller, store } = await controllerSession(context);
	const { cue, first, second } = fixture(text);
	await importSelected(controller, [second, cue, first], destination);
	assert.ok(controller.project);
	const project = projectForRuntimeConsumers(controller.project);
	assert.equal(project.sampleRate, 48_000);
	assert.deepEqual(project.clips.map(({ title, timelineStartFrame, durationFrames }) => [title, timelineStartFrame, durationFrames]), [
		['Disc A', 0, 60_000], ['Disc B', 60_000, 36_000],
	]);
	const audio = project.tracks.filter(track => track.type === 'audio' && track.clipIds?.length);
	assert.equal(audio.length, 1);
	assert.equal(audio[0]?.name, 'Two disc fixture');
	assert.deepEqual(project.sources.map(source => [source.name, source.frameCount, source.sampleRate]), [
		['Disc A.wav', 55_125, 44_100], ['Disc B.wav', 24_000, 32_000],
	]);
	for (const [index, source] of project.sources.entries()) {
		const chunk = await store.readSourceChunk(source.storageKey, 0);
		assert.equal(chunk?.channels[0]?.[0], index ? -.25 : .125);
	}
	const labels = project.tracks.filter(track => track.type === 'label').flatMap(track => track.labels);
	assert.ok(project.timelineAnnotations);
	if (destination === 'markers') {
		assert.deepEqual(project.timelineAnnotations.map(cue => [cue.name, cue.timelineStartFrame]), [['Opening', 9_600], ['Answer', 79_200]]);
		assert.equal(controller.getSnapshot().status.message, 'Markers: 2');
		assert.deepEqual(labels, []);
	} else {
		assert.deepEqual(labels.map(label => [label.title, label.startFrame, label.endFrame]), [['Opening', 9_600, 9_600], ['Answer', 79_200, 79_200]]);
		assert.deepEqual(project.timelineAnnotations, []);
	}
	controller.actions.edit.undo();
	assert.equal(controller.project?.clips.length, 0);
	assert.equal(controller.project?.sources.length, 0);
	assert.equal(controller.project?.timelineAnnotations.length, 0);
	assert.ok(!controller.project?.tracks.some(track => track.type === 'label'));
});

test('cancelled or ambiguous selected CUE programs publish no companion clips or cues', async context => {
	const { controller } = await controllerSession(context);
	const { cue, first, second } = fixture();
	await importSelected(controller, [cue, second, first], null);
	assert.equal(controller.project?.clips.length, 0);
	assert.equal(controller.project?.timelineAnnotations.length, 0);
	await assert.rejects(() => importSelected(controller, [cue, first, second, fixture().first], 'markers'), { code: 'CUE_COMPANION_AMBIGUOUS' });
	assert.equal(controller.project?.clips.length, 0);
	assert.equal(controller.project?.timelineAnnotations.length, 0);
});

test('relative CUE references with two selected files of the same name remain ambiguous', async context => {
	const { controller } = await controllerSession(context);
	const { cue, first, second } = fixture(relativeSheet);
	await assert.rejects(() => importSelected(controller, [cue, first, second, fixture().first], 'markers'),
		{ code: 'CUE_COMPANION_AMBIGUOUS' });
	assert.equal(controller.project?.clips.length, 0);
	assert.equal(controller.project?.sources.length, 0);
});

test('CUE program rollback removes staged PCM when a later local index exceeds its source', async context => {
	const { controller, store } = await controllerSession(context);
	const { cue, first, second } = fixture(sheet.replace('00:00:30', '00:01:00'));
	const sourceIds: string[] = [];
	const beginWrite = store.beginSourceWrite.bind(store);
	context.mock.method(store, 'beginSourceWrite', (id: string, metadata: Parameters<typeof beginWrite>[1]) => {
		sourceIds.push(id);
		return beginWrite(id, metadata);
	});
	await assert.rejects(() => importSelected(controller, [cue, first, second], 'markers'), { code: 'CUE_INDEX_OUTSIDE_MEDIA' });
	assert.equal(sourceIds.length, 2);
	for (const id of sourceIds) assert.equal(await store.getSourceMetadata(id), null);
	assert.equal(controller.project?.clips.length, 0);
	assert.equal(controller.project?.timelineAnnotations.length, 0);
});

test('a project switch interrupts a CUE bundle and retires media already staged for it', async context => {
	const { controller, store } = await controllerSession(context);
	const { cue, first, second } = fixture();
	const entered = deferred<void>(), resume = deferred<void>();
	const sourceIds: string[] = [];
	const beginWrite = store.beginSourceWrite.bind(store);
	context.mock.method(store, 'beginSourceWrite', async (id: string, metadata: Parameters<typeof beginWrite>[1]) => {
		sourceIds.push(id);
		if (sourceIds.length === 2) { entered.resolve(); await resume.promise; }
		return beginWrite(id, metadata);
	});
	const starting = importSelected(controller, [cue, second, first], 'markers');
	const outcome = assert.rejects(starting, { name: 'AbortError' });
	try {
		await entered.promise;
		assert.ok(await store.getSourceMetadata(sourceIds[0]!));
		const replacementId = await controller.actions.project.create({ title: 'Replacement' });
		assert.equal(controller.project?.id, replacementId);
	} finally { resume.resolve(); }
	await outcome;
	for (const id of sourceIds) assert.equal(await store.getSourceMetadata(id), null);
	assert.equal(controller.project?.title, 'Replacement');
	assert.equal(controller.project?.clips.length, 0);
	assert.equal(controller.project?.timelineAnnotations.length, 0);
});

for (const [text, missingSecond, code] of [
	[sheet, true, 'CUE_COMPANION_MISSING'],
	[sheet.replace('Disc A.wav', '../Disc A.wav'), false, 'CUE_COMPANION_NAME'],
	[sheet.replace('Disc A.wav', 'CD one\\..\\Disc A.wav'), false, 'CUE_COMPANION_NAME'],
	[sheet.replace('Disc A.wav', '/CD one/Disc A.wav'), false, 'CUE_COMPANION_NAME'],
	[sheet.replace('Disc A.wav', 'Z:\\CD one\\Disc A.wav'), false, 'CUE_COMPANION_NAME'],
	[sheet.replace('Disc A.wav', 'https://example.test/Disc A.wav'), false, 'CUE_COMPANION_NAME'],
	[sheet.replace('INDEX 01 00:00:30', 'PREGAP 00:01:00\n INDEX 01 00:00:30'), false, 'CUE_PROGRAM_GEOMETRY'],
] as const) test(`CUE preflight reports ${code} before importing loose or companion media`, async context => {
	const { controller } = await controllerSession(context);
	const { cue, first, second } = fixture(text);
	await assert.rejects(() => importSelected(controller, missingSecond ? [cue, first] : [cue, first, second], 'labels'), { code });
	assert.equal(controller.project?.clips.length, 0);
	assert.equal(controller.project?.sources.length, 0);
	assert.ok(!controller.project?.tracks.some(track => track.type === 'label'));
});

for (const [text, missingSecond, code] of [
	[sheet, true, 'CUE_COMPANION_MISSING'],
	[sheet.replace('00:00:30', '00:00:99'), false, 'INVALID_TIMESTAMP'],
	[sheet.replace('00:00:30', '00:01:00'), false, 'CUE_INDEX_OUTSIDE_MEDIA'],
] as const) test(`an independent WAV imports after a CUE programme fails with ${code}`, async context => {
	const { controller, store } = await controllerSession(context);
	const { cue, first, second } = fixture(text);
	const loose = audio('Unrelated.wav', 48_000, 4_800, .5);
	await assert.rejects(() => importSelected(controller, missingSecond ? [cue, loose, first] : [cue, loose, first, second], 'markers'), { code });
	assert.deepEqual(controller.project?.clips.map(clip => clip.title), ['Unrelated']);
	assert.deepEqual(controller.project?.sources.map(source => source.name), ['Unrelated.wav']);
	assert.equal(controller.project?.timelineAnnotations.length, 0);
	const storageKey = controller.project?.sources[0]?.storageKey;
	assert.ok(storageKey);
	assert.equal((await store.readSourceChunk(storageKey, 0))?.channels[0]?.[0], .5);
});

test('a selected data FILE cannot turn a multi-file CUE programme into a single-file marker import', async context => {
	const { controller } = await controllerSession(context);
	const { cue, first, second } = fixture(sheet.replace('TRACK 02 AUDIO', 'TRACK 02 MODE1/2352'));
	await assert.rejects(() => importSelected(controller, [cue, second, first], 'markers'), { code: 'CUE_PROGRAM_GEOMETRY' });
	assert.equal(controller.project?.clips.length, 0);
	assert.equal(controller.project?.timelineAnnotations.length, 0);
});

test('a selected non-audio companion reports the CUE file requirement and rolls back earlier PCM', async context => {
	const { controller } = await controllerSession(context);
	const { cue, first } = fixture(sheet.replace('Disc B.wav', 'Disc B.mp4'));
	const video = new File(['unreadable video'], 'Disc B.mp4', { type: 'video/mp4' });
	await assert.rejects(() => importSelected(controller, [cue, video, first], 'markers'), { code: 'CUE_COMPANION_AUDIO' });
	assert.equal(controller.project?.sources.length, 0);
	assert.equal(controller.project?.clips.length, 0);
});

test('a malformed FILE directive reserves recognized companions and leaves independent audio available', async context => {
	const { controller } = await controllerSession(context);
	const { cue, first } = fixture(sheet.replace('FILE "Disc B.wav" WAVE', 'FILE "Disc B.wav"'));
	const loose = audio('Unrelated.wav', 48_000, 4_800);
	await assert.rejects(() => importSelected(controller, [cue, first, loose], 'markers'), { code: 'INVALID_FILE' });
	assert.deepEqual(controller.project?.clips.map(clip => clip.title), ['Unrelated']);
	assert.deepEqual(controller.project?.sources.map(source => source.name), ['Unrelated.wav']);
});

test('an unreadable CUE does not reserve unrelated audio without a recognized FILE reference', async context => {
	const { controller } = await controllerSession(context);
	const { cue } = fixture();
	context.mock.method(cue, 'arrayBuffer', () => Promise.reject(new DOMException('The selected CUE could not be read.', 'NotReadableError')));
	const loose = audio('Unrelated.wav', 48_000, 4_800);
	await assert.rejects(() => importSelected(controller, [cue, loose], 'markers'), { name: 'NotReadableError' });
	assert.deepEqual(controller.project?.clips.map(clip => clip.title), ['Unrelated']);
});
