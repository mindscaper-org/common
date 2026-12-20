/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { importWorkspaceRoutedFiles } from '../src/common/editor/ui/workspace/import-workspace-routed-files.ts';
import { extendedWaveImportFixture } from './helpers/audio-format-import-cases.ts';
import { storedChannel } from './helpers/audio-editor-multitrack-selection-harness.js';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const sampleRate = 48_000;
const frames = 4800;
const sentinelCount = 0xffff_ffff;
const unsafeCount = BigInt(Number.MAX_SAFE_INTEGER) + 1n;

type Controller = Awaited<ReturnType<typeof controllerSession>>['controller'];

async function importRf64(controller: Controller, file: File): Promise<void> {
	await importWorkspaceRoutedFiles({
		controller, files: [file], importOptions: { destination: 'timeline' }, projectBinVisible: false,
		openProjectFile: () => assert.fail('Unexpected project route'),
		requestCueImport: () => assert.fail('Unexpected CUE route'),
	});
}

function rf64WithFact({ sampleCount, fact, factAfterData, truncate }: Readonly<{
	sampleCount: bigint; fact?: number | 'short'; factAfterData?: boolean; truncate?: boolean;
}>) {
	const { buffer, expectedPcm } = extendedWaveImportFixture('RF64');
	buffer.writeBigUInt64LE(sampleCount, 36);
	let bytes = buffer;
	if (fact !== undefined) {
		const chunk = Buffer.alloc(fact === 'short' ? 10 : 12);
		chunk.write('fact');
		chunk.writeUInt32LE(chunk.length - 8, 4);
		if (fact !== 'short') chunk.writeUInt32LE(fact, 8);
		bytes = factAfterData ? Buffer.concat([buffer, chunk])
			: Buffer.concat([buffer.subarray(0, 72), chunk, buffer.subarray(72)]);
		bytes.writeBigUInt64LE(BigInt(bytes.length - 8), 20);
	}
	const complete = truncate ? bytes.subarray(0, -4) : bytes;
	return { file: new File([Uint8Array.from(complete)], 'Recorder take.rf64'), expectedPcm };
}

for (const factAfterData of [false, true]) test(`File Import uses the finite RF64 fact ${factAfterData ? 'after' : 'before'} data when its unused ds64 count exceeds the safe integer range`, async context => {
	const { controller, store } = await controllerSession(context);
	const { file, expectedPcm } = rf64WithFact({ sampleCount: unsafeCount, fact: frames, factAfterData });
	await importRf64(controller, file);
	const project = clipboardProject(controller.project);
	assert.equal(project.clips.length, 1);
	const [clip] = project.clips;
	assert.ok(clip?.kind === 'audio');
	assert.equal(clip.timelineStartFrame, 0);
	assert.equal(clip.durationFrames, frames);
	const source = project.sources.find(candidate => candidate.id === clip.sourceId);
	assert.ok(source?.kind === 'audio');
	assert.deepEqual([source.sampleRate, source.channelCount, source.frameCount], [sampleRate, 2, frames]);
	for (const [channel, expected] of expectedPcm.entries()) {
		assert.deepEqual(await storedChannel(store, clip.sourceId, channel), expected);
	}
	assert.equal(controller.getSnapshot().status.state, 'success');
});

for (const [problem, options, reason] of [
	['sentinel fact and out-of-range ds64', { sampleCount: unsafeCount, fact: sentinelCount }, /RF64 ds64 sample count exceeds the JavaScript safe integer range/u],
	['absent fact and out-of-range ds64', { sampleCount: unsafeCount }, /RF64 ds64 sample count exceeds the JavaScript safe integer range/u],
	['absent fact and zero ds64', { sampleCount: 0n }, /RF64 ds64 sample count does not match the PCM frame count/u],
	['a contradictory finite fact', { sampleCount: 4800n, fact: frames - 1 }, /RF64 fact sample count does not match the PCM frame count/u],
	['a contradictory finite fact and out-of-range ds64', { sampleCount: unsafeCount, fact: frames + 1 }, /RF64 fact sample count does not match the PCM frame count/u],
	['an incomplete fact', { sampleCount: 4800n, fact: 'short' }, /RF64 fact chunk is too small/u],
	['a truncated payload', { sampleCount: 4800n, fact: frames, truncate: true }, /RF64 payload is truncated/u],
] as const) test(`File Import still rejects RF64 with ${problem}`, async context => {
	const { controller } = await controllerSession(context);
	const { file } = rf64WithFact(options);
	await importRf64(controller, file);
	const project = clipboardProject(controller.project);
	assert.equal(project.clips.length, 0);
	assert.equal(project.sources.length, 0);
	const status = controller.getSnapshot().status;
	assert.equal(status.state, 'error');
	assert.match(status.message, reason);
});
