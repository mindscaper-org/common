/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { chunkRecord, copyOnWriteFixture, sourceFixture, sourceRecord } from './helpers/owned-source-read-session-fixture.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

test('whole-buffer loading refuses a replacement clock before decoding PCM', async () => {
	const fixture = sourceFixture([sourceRecord('audio', 'original')], [
		chunkRecord('original', 0, 0.125),
		chunkRecord('replacement', 0, 0.75),
	]);
	await assert.rejects(fixture.reader.loadAudioBuffer('audio', {
		createBuffer(channels, frames, rate) {
			assert.equal(rate, 48_000);
			fixture.metadata.set('audio', sourceRecord('audio', 'replacement', { sampleRate: 24_000 }));
			return destination(channels, frames, rate);
		},
	}), /generation changed/u);
	assert.deepEqual(fixture.decoded, []);
	const recovered = await fixture.reader.loadAudioBuffer('audio', { createBuffer: destination });
	assert.equal(recovered.sampleRate, 24_000);
	assert.deepEqual(recovered.getChannelData(0), Float32Array.of(0.75));
});

test('whole-buffer loading fences an owned source again after the PCM stream closes', async () => {
	const fixture = sourceFixture(
		[sourceRecord('audio', 'original')],
		[chunkRecord('original', 0, 0.125), chunkRecord('replacement', 0, 0.75)],
		{ afterDecode() { fixture.metadata.set('audio', sourceRecord('audio', 'replacement')); } },
	);
	await assert.rejects(fixture.reader.loadAudioBuffer('audio', { createBuffer: destination }), /generation changed/u);
	assert.deepEqual(fixture.decoded, ['original:0']);
});

test('whole-buffer loading fences the base of a copy-on-write stream without switching to point reads', async (context) => {
	const fixture = copyOnWriteFixture();
	const pointRead = context.mock.method(fixture.records, 'chunk');
	const intact = await fixture.reader.loadAudioBuffer('derived', { createBuffer: destination });
	assert.deepEqual(intact.getChannelData(0), Float32Array.of(-0.5, 0.75));
	await assert.rejects(fixture.reader.loadAudioBuffer('derived', {
		createBuffer(channels, frames, rate) {
			const buffer = destination(channels, frames, rate);
			return { ...buffer, copyToChannel(samples: Float32Array, channel: number, offset = 0) {
				buffer.copyToChannel(samples, channel, offset);
				if (offset === 0) fixture.metadata.set('base', sourceRecord('base', 'other-base', { chunkCount: 2 }));
			} };
		},
	}), /generation changed/u);
	assert.equal(pointRead.mock.callCount(), 0);
	assert.deepEqual(fixture.metadataBatches, [['derived', 'base'], ['derived', 'base']]);
});

for (const [label, frames, channels] of [
	['short plane', 2, [Float32Array.of(0.25)]],
	['missing plane in a sparse array', 2, new Array<Float32Array>(1)],
	['oversized plane', 2, [Float32Array.of(0.25, 0.5, 0.75)]],
	['extra plane', 2, [Float32Array.of(0.25, 0.5), new Float32Array(2)]],
	['over-budget chunk', 3, [Float32Array.of(0.25, 0.5, 0.75)]],
] as const) {
	test(`whole-buffer loading rejects an invalid chunk (${label}) before copying PCM`, async () => {
		const fixture = sourceFixture([sourceRecord('audio', 'source', { frameCount: 2, frameLength: 2, chunkFrames: 2 })], [
			{ ...chunkRecord('source', 0, 0.25), frames, channels },
		]);
		let copied = 0;
		await assert.rejects(fixture.reader.loadAudioBuffer('audio', {
			createBuffer: () => ({ getChannelData: () => new Float32Array(2), copyToChannel: () => { copied++; } }),
		}), /geometry|frame count|channel count/u);
		assert.deepEqual(fixture.decoded, frames === 2 ? ['source:0'] : []);
		assert.equal(copied, 0);
	});
}

function destination(channelCount: number, frameCount: number, sampleRate: number) {
	const channels = createFixtureArray(channelCount, () => new Float32Array(frameCount));
	return {
		sampleRate,
		getChannelData: (channel: number) => channels[channel],
		copyToChannel: (samples: Float32Array, channel: number, offset = 0) => {
			channels[channel].set(samples.subarray(0, frameCount - offset), offset);
		},
	};
}
