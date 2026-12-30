/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createRiffBextChunk } from '../src/common/editor/broadcast-wave.ts';
import { importWorkspaceRoutedFiles } from '../src/common/editor/ui/workspace/import-workspace-routed-files.ts';
import { inspectWavBlobPcm, streamWavBlobPcm } from '../src/common/editor/wav-import.js';
import { encodeWav } from '../src/common/editor/wav.js';
import { extendedWaveImportFixture } from './helpers/audio-format-import-cases.ts';
import { storedChannel } from './helpers/audio-editor-multitrack-selection-harness.js';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createReviewedAudioCodecRuntime } from './helpers/reviewed-audio-codec-runtime.ts';
import { dataViewOf } from '../src/common/foundation/data-view.ts';

type Controller = Awaited<ReturnType<typeof controllerSession>>['controller'];

function importSelectedAudio(controller: Controller, file: File): Promise<number> {
	return importWorkspaceRoutedFiles({
		controller, files: [file], importOptions: { destination: 'timeline' }, projectBinVisible: false,
		openProjectFile: () => assert.fail('Unexpected project route'),
		requestCueImport: () => assert.fail('Unexpected CUE route'),
	});
}

for (const dialect of ['RIFF', 'RF64', 'BW64'] as const) test(`File Import recovers exact ${dialect} PCM with an inconsistent header byte rate`, async context => {
	const { controller, store } = await controllerSession(context, { ffmpeg: createReviewedAudioCodecRuntime() });
	const { buffer, expectedPcm } = extendedWaveImportFixture(dialect === 'BW64' ? dialect : 'RF64');
	if (dialect === 'RIFF') {
		buffer.write('RIFF');
		buffer.writeUInt32LE(buffer.length - 8, 4);
		buffer.write('JUNK', 12);
		buffer.writeUInt32LE(4800 * 4, 76);
	}
	await importSelectedAudio(controller, new File([Uint8Array.from(buffer)], 'Correct recording.wav'));
	assert.equal(clipboardProject(controller.project).clips.length, 1);
	assert.doesNotMatch(controller.getSnapshot().status.message, /corrected/u);

	buffer.writeUInt32LE(191_999, 64);
	const file = new File([Uint8Array.from(buffer)], 'Recorder take.wav');
	await importSelectedAudio(controller, file);
	const project = clipboardProject(controller.project);
	assert.equal(project.clips.length, 2);
	const clip = project.clips.find(candidate => candidate.title === 'Recorder take');
	assert.ok(clip?.kind === 'audio');
	assert.equal(clip.timelineStartFrame, 0);
	assert.equal(clip.durationFrames, 4800);
	const source = project.sources.find(candidate => candidate.id === clip.sourceId);
	assert.ok(source?.kind === 'audio');
	assert.deepEqual([source.sampleRate, source.channelCount, source.frameCount], [48_000, 2, 4800]);
	for (const [channel, expected] of expectedPcm.entries()) {
		assert.deepEqual(await storedChannel(store, clip.sourceId, channel), expected);
	}
	const status = controller.getSnapshot().status;
	assert.equal(status.state, 'success');
	assert.match(status.message, /WAV byte rate was corrected/u);
	assert.equal((await inspectWavBlobPcm(file)).byteRate, 192_000);
	assert.equal(new DataView(await file.slice(64, 68).arrayBuffer()).getUint32(0, true), 191_999);
});

test('a stale float WAV byte rate preserves exact PCM and trailing metadata', async () => {
	const pcm = Float32Array.of(-0.25, 0.75);
	const bytes = encodeWav([pcm], {
		bitDepth: 32, float: true, sampleRate: 48_000,
		trailingChunks: createRiffBextChunk({ description: 'Recorder note' }),
	});
	assert.equal(Buffer.from(bytes.subarray(12, 16)).toString('ascii'), 'fmt ');
	dataViewOf(bytes).setUint32(28, 0, true);
	const blob = new Blob([new Uint8Array(bytes)]);
	const descriptor = await inspectWavBlobPcm(blob);
	assert.ok(descriptor);
	assert.equal(descriptor.bext?.description, 'Recorder note');
	assert.equal(descriptor.byteRate, 192_000);
	assert.equal(descriptor.sampleFormat, 'float32');
	assert.equal(descriptor.metadataWarnings[0]?.code, 'wav-byte-rate-corrected');
	const samples: number[] = [];
	await streamWavBlobPcm(blob, { descriptor, onChunk: (channels: Float32Array[]) => { samples.push(...channels[0]); } });
	assert.deepEqual(samples, [...pcm]);
});

for (const [problem, change, reason] of [
	['incorrect block alignment', (bytes: Buffer) => { bytes.writeUInt16LE(2, 68); }, /WAV block alignment/u],
	['short data', (bytes: Buffer) => bytes.subarray(0, -4), /RF64 payload is truncated/u],
	['contradictory sample count', (bytes: Buffer) => { bytes.writeBigUInt64LE(4799n, 36); }, /sample count does not match/u],
	['compressed codec', (bytes: Buffer) => { bytes.writeUInt16LE(6, 56); }, /WAV format 6 is compressed or unsupported/u],
	['unknown codec', (bytes: Buffer) => { bytes.writeUInt16LE(0x7ffe, 56); }, /WAV format 32766 is compressed or unsupported/u],
	['unrepresentable byte rate', (bytes: Buffer) => { bytes.writeUInt32LE(0x4000_0000, 60); }, /WAV byte rate must be/u],
] as const) test(`File Import still rejects RF64 with ${problem} and a stale byte rate`, async context => {
	const { controller } = await controllerSession(context);
	const { buffer } = extendedWaveImportFixture('RF64');
	buffer.writeUInt32LE(191_999, 64);
	const bytes = change(buffer) ?? buffer;
	await importSelectedAudio(controller, new File([Uint8Array.from(bytes)], 'Invalid take.wav'));
	const project = clipboardProject(controller.project);
	assert.equal(project.clips.length, 0);
	assert.equal(project.sources.length, 0);
	const status = controller.getSnapshot().status;
	assert.equal(status.state, 'error');
	assert.match(status.message, reason);
});
