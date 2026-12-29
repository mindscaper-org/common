/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { decodeLegacyAupProject } from '../src/common/editor/aup-legacy.js';
import { convertLegacyAupToProject } from '../src/common/editor/aup-legacy-conversion.js';
import { createLegacyAudacityProjectImport } from '../src/common/editor/controller/import/internal/legacy-audacity-project-import.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { deferred as createTestDeferred } from './helpers/async-test-control.ts';

function convert(clips: Record<string, unknown>[]) {
	let id = 0;
	return convertLegacyAupToProject({ sampleRate: 48_000, tracks: [
		{ type: 'audio', name: 'Voice', rate: 48_000, clips },
	] }, { idFactory: (prefix: string) => `${prefix}-${++id}` });
}

test('empty legacy AUP audio tracks remain available for recording and edits', () => {
	const imported = convert([]);
	assert.equal(imported.project.tracks.length, 1);
	assert.equal(imported.project.tracks[0]?.name, 'Voice');
});

test('out-of-order legacy AUP clips do not become unnecessary separate tracks', () => {
	const imported = convert([
		{ name: 'Late', channels: [new Float32Array(48_000)], startSeconds: 2 },
		{ name: 'Early', channels: [new Float32Array(48_000)], startSeconds: 0 },
	]);
	assert.equal(imported.project.tracks.length, 1);
	const clipIds = imported.project.tracks[0]?.clipIds;
	assert.ok(Array.isArray(clipIds));
	assert.equal(clipIds.length, 2);
});

test('legacy AUP keeps independent PCM rates and panning for linked channels with unequal sample rates', async () => {
	const left = Float32Array.of(0.25, -0.5, 0.125, -0.25);
	const right = Float32Array.of(-0.25, 0.5, -0.125, 0.25);
	const xml = `<project rate="48000"><wavetrack linked="1" channel="0" rate="48000">
		<waveclip offset="1"><sequence><waveblock><pcmaliasblockfile aliasfile="left.wav" aliasstart="0" aliaslen="4" aliaschannel="0"/>
		</waveblock></sequence></waveclip></wavetrack>
		<wavetrack channel="1" rate="24000"><waveclip offset="1"><sequence><waveblock>
		<pcmaliasblockfile aliasfile="right.wav" aliasstart="0" aliaslen="4" aliaschannel="0"/></waveblock></sequence></waveclip>
		</wavetrack></project>`;
	const recordings = [new File([Uint8Array.from(encodeWav([left], { sampleRate: 48_000, float: true, bitDepth: 32, dither: false }))], 'left.wav'),
		new File([Uint8Array.from(encodeWav([right], { sampleRate: 24_000, float: true, bitDepth: 32, dither: false }))], 'right.wav')];
	const imported = convertLegacyAupToProject(await decodeLegacyAupProject(new File([xml], 'stereo.aup'), recordings));
	assert.deepEqual(imported.sources.map(source => source.sampleRate), [48_000, 24_000]);
	assert.deepEqual(imported.sources.map(source => source.channels), [[left], [right]]);
	assert.deepEqual(imported.project.tracks.map(track => track.pan), [-1, 1]);
	assert.deepEqual(imported.project.clips.map(clip => [clip.timelineStartFrame, clip.durationFrames]), [[48_000, 4], [48_000, 8]]);
});

test('legacy AUP rejects inconsistent block positions and declared sequence lengths', async () => {
	for (const sequence of [
		'<sequence numsamples="4"><waveblock start="2"><silentblockfile len="4"/></waveblock></sequence>',
		'<sequence numsamples="8"><waveblock start="0"><silentblockfile len="4"/></waveblock></sequence>',
	]) {
		const xml = `<project rate="48000"><wavetrack><waveclip>${sequence}</waveclip></wavetrack></project>`;
		await assert.rejects(decodeLegacyAupProject(new File([xml], 'inexact.aup'), []), /sequence|block position/iu);
	}
});

test('cancelling legacy AUP while decoding prevents conversion and project publication', async () => {
	const { promise: decoding, resolve: finishDecode } = createTestDeferred<unknown>();
	const calls: string[] = [];
	const importer = createLegacyAudacityProjectImport({
		copy: { aupImporting: 'Importing' },
		getProject: () => ({ id: 'current' }),
		preflightStorage: async () => undefined,
		setStatus: () => undefined,
		decodeLegacyAupProject: () => decoding,
		convertLegacyAupToProject: () => { calls.push('convert'); return { warnings: [] }; },
		createStableId: () => 'new-project',
		stripExtension: () => 'Legacy',
		formatLegacyAupWarning: (warning: unknown) => String(warning),
		persistDecodedLegacyAupProject: async () => { calls.push('publish'); return {}; },
	});
	const controller = new AbortController();
	const pending = importer(new File(['<project/>'], 'legacy.aup'), [], { signal: controller.signal });
	await Promise.resolve();
	controller.abort(new DOMException('Canceled import', 'AbortError'));
	finishDecode?.({ tracks: [] });
	await assert.rejects(pending, { name: 'AbortError' });
	assert.deepEqual(calls, []);
});
