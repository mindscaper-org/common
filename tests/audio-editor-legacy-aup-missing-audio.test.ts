/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { decodeLegacyAupProject, LegacyAupError } from '../src/common/editor/aup-legacy.js';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { legacyAupFiles } from './helpers/more200-legacy-aup-file.ts';
import { readPcm } from './helpers/project-store-pcm-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

function missingMediaProject() {
	return new File([`<project rate="48000" projname="Recovered_data">
		<wavetrack name="Voice" rate="48000"><waveclip offset="2"><sequence numsamples="10">
		<waveblock start="0"><simpleblockfile filename="e0000.au" len="2"/></waveblock>
		<waveblock start="2"><simpleblockfile filename="e0001.au" len="3"/></waveblock>
		<waveblock start="5"><pcmaliasblockfile aliasfile="missing-take.wav" aliasstart="4" aliaslen="2" aliaschannel="0"/></waveblock>
		<waveblock start="7"><silentblockfile len="1"/></waveblock>
		<waveblock start="8"><simpleblockfile filename="e0000.au" len="2"/></waveblock>
		</sequence></waveclip></wavetrack></project>`], 'Recovered.aup');
}

test('ordinary legacy AUP import recovers known missing block and alias spans around available audio', async context => {
	const { controller, store } = await controllerSession(context, { adaptAudacityProject: importSoundscaperAudacityProject });
	const { dataFile } = legacyAupFiles('utf-8');
	const previous = controller.project;
	assert.ok(previous);
	await controller.actions.project.importFiles([missingMediaProject(), dataFile]);
	await controller.actions.project.flush();
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	assert.notEqual(project.id, previous.id);
	const [clip] = project.clips;
	assert.ok(clip);
	assert.equal(clip.timelineStartFrame, 96_000);
	assert.equal(clip.durationFrames, 10);
	const source = project.sources.find(item => item.id === clip.sourceId);
	assert.ok(source?.kind === 'audio');
	const [pcm] = await readPcm(store, source.storageKey);
	assert.deepEqual([...pcm!], [0.25, -0.25, 0, 0, 0, 0, 0, 0, 0.25, -0.25]);
	assert.partialDeepStrictEqual(project.opaqueExtensions, { legacyAupMissingAudioSamples: 5 });
	assert.match(controller.getSnapshot().status.message, /silence for 5 missing audio samples/u);
	assert.deepEqual(await store.loadProject(project.id), project);
});

test('legacy recovery preserves strict and wholly unavailable refusal paths', async () => {
	const { dataFile } = legacyAupFiles('utf-8');
	for (const [files, recoverMissingAudio] of [[[dataFile], false], [[], true]] as const) {
		await assert.rejects(decodeLegacyAupProject(missingMediaProject(), files, { recoverMissingAudio }),
			(error: unknown) => error instanceof LegacyAupError && error.code === 'MISSING_BLOCK_FILES');
	}
});

for (const damage of ['truncated samples', 'unreadable header'] as const) test(`legacy editing import retains available PCM around ${damage}`, async context => {
	const { controller, store } = await controllerSession(context, { adaptAudacityProject: importSoundscaperAudacityProject });
	const { dataFile } = legacyAupFiles('utf-8');
	const damaged = new File([damage === 'truncated samples' ? dataFile.slice(0, 32) : new Uint8Array(24)], 'e0001.au');
	const xml = `<project rate="48000"><wavetrack name="Voice" rate="48000"><waveclip offset="2"><sequence numsamples="6">
		<waveblock start="0"><simpleblockfile filename="e0001.au" len="4"/></waveblock>
		<waveblock start="4"><simpleblockfile filename="e0000.au" len="2"/></waveblock>
		</sequence></waveclip></wavetrack></project>`;
	const file = new File([xml], 'Recovered.aup');
	await assert.rejects(decodeLegacyAupProject(file, [dataFile, damaged]),
		(error: unknown) => error instanceof LegacyAupError && error.code === 'CORRUPT_BLOCK_FILES');
	await controller.actions.project.importFiles([file, dataFile, damaged]);
	await controller.actions.project.flush();
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	const [clip] = project.clips;
	assert.ok(clip);
	assert.equal(clip.timelineStartFrame, 96_000);
	assert.equal(clip.durationFrames, 6);
	const source = project.sources.find(item => item.id === clip.sourceId);
	assert.ok(source?.kind === 'audio');
	const [pcm] = await readPcm(store, source.storageKey);
	const readablePrefix = damage === 'truncated samples';
	assert.deepEqual([...pcm!], [readablePrefix ? 0.25 : 0, readablePrefix ? -0.25 : 0, 0, 0, 0.25, -0.25]);
	assert.partialDeepStrictEqual(project.opaqueExtensions, { legacyAupMissingAudioSamples: readablePrefix ? 2 : 4 });
});

test('a completely unreadable block set still reports corruption', async () => {
	const xml = '<project rate="48000"><wavetrack><waveclip><sequence><waveblock><simpleblockfile filename="bad.au" len="4"/></waveblock></sequence></waveclip></wavetrack></project>';
	await assert.rejects(decodeLegacyAupProject(new File([xml], 'Recovered.aup'), [new File([new Uint8Array(24)], 'bad.au')],
		{ recoverMissingAudio: true }), (error: unknown) => error instanceof LegacyAupError && error.code === 'CORRUPT_BLOCK_FILES');
});
