/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { decodeLegacyAupProject } from '../src/common/editor/aup-legacy.js';
import { convertLegacyAupToProject } from '../src/common/editor/aup-legacy-conversion.js';

test('legacy AUP progress failures propagate without being relabeled as corrupt blocks', async () => {
	const calls = { blockReads: 0 };
	const progressFailure = new Error('progress reporting failed');
	const xml = projectXml([
		wavetrackXml('e0000.au', 1),
	]);

	await assert.rejects(
		decodeLegacyAupProject(
			projectFile(xml),
			[blockFile('e0000.au', [0.25], calls)],
			{
				onProgress() {
					throw progressFailure;
				},
			},
		),
		(error: unknown) => error === progressFailure,
	);
	assert.equal(calls.blockReads, 1);
});

for (const fixture of [
	{ name: 'sample clocks', rightRate: 22_050, rightFrames: 4, offset: 0, trim: 0, start: 0, duration: 8 },
	{ name: 'clip lengths', rightRate: 44_100, rightFrames: 3, offset: 0, trim: 0, start: 0, duration: 3 },
	{ name: 'one-frame offsets', rightRate: 44_100, rightFrames: 4, offset: 1 / 44_100, trim: 0, start: 1, duration: 4 },
	{ name: 'source trims', rightRate: 44_100, rightFrames: 4, offset: -1 / 44_100, trim: 1 / 44_100, start: 0, duration: 3 },
]) {
	test(`legacy AUP preserves linked channels with independent ${fixture.name}`, async () => {
		const calls = { blockReads: 0 };
		const leftSamples = [0.25, 0.5, 0.75, 0.125];
		const rightSamples = [-0.25, -0.5, -0.75, -0.125].slice(0, fixture.rightFrames);
		const xml = projectXml([
			wavetrackXml('left.au', leftSamples.length, ' linked="1" channel="0" pan=".5"'),
			wavetrackXml('right.au', rightSamples.length, ` channel="1" rate="${fixture.rightRate}"`,
				` offset="${fixture.offset}" trimleft="${fixture.trim}"`),
		]);
		const decoded = await decodeLegacyAupProject(projectFile(xml),
			[blockFile('left.au', leftSamples, calls), blockFile('right.au', rightSamples, calls)],
			{ blockLimits: { maximumRetainedPcmBytes: 4 * (leftSamples.length + rightSamples.length) } });
		const { project, sources } = convertLegacyAupToProject(decoded);

		assert.equal(calls.blockReads, 2);
		assert.deepEqual(project.tracks.map(track => track.pan), [0, 1]);
		assert.deepEqual(sources.map((source: { sampleRate: number }) => source.sampleRate), [44_100, fixture.rightRate]);
		assert.deepEqual(sources.map((source: { channels: Float32Array[] }) =>
			source.channels.map(channel => [...channel])), [[leftSamples], [rightSamples]]);
		assert.deepEqual(project.clips.map(clip => clip.timelineStartFrame), [0, fixture.start]);
		assert.deepEqual(project.clips.map(clip => clip.durationFrames), [4, fixture.duration]);
		assert.equal(project.clips[1].sourceStartFrame, fixture.trim ? 1 : 0);
	});
}

test('legacy AUP independent linked channels only charge PCM that they retain', async () => {
	const calls = { blockReads: 0 };
	const xml = projectXml([
		'<wavetrack linked="1" channel="0"><waveclip><sequence><waveblock><silentblockfile len="2"/></waveblock></sequence>'
			+ '<envelope><controlpoint t="0" val=".5"/></envelope></waveclip>'
			+ '<waveclip offset="1"><sequence><waveblock><silentblockfile len="2"/></waveblock></sequence></waveclip></wavetrack>',
		wavetrackXml('right.au', 2, ' channel="1"'),
	]);
	const decoded = await decodeLegacyAupProject(projectFile(xml), [blockFile('right.au', [0.25, 0.5], calls)], {
		blockLimits: { maximumRetainedPcmBytes: 24 },
	});

	assert.equal(calls.blockReads, 1);
	assert.deepEqual(decoded.tracks.map((track: { clips: unknown[] }) => track.clips.length), [2, 1]);
});

test('legacy AUP conversion retains admitted equal-length linked channel arrays', async () => {
	const calls = { blockReads: 0 };
	const xml = projectXml([
		wavetrackXml('left.au', 2, ' linked="1" channel="0"'),
		wavetrackXml('right.au', 2, ' channel="1"'),
	]);
	const decoded = await decodeLegacyAupProject(
		projectFile(xml),
		[
			blockFile('left.au', [0.25, 0.5], calls),
			blockFile('right.au', [-0.25, -0.5], calls),
		],
	);
	const admittedChannels = decoded.tracks[0].clips[0].channels;
	let nextId = 0;
	const converted = convertLegacyAupToProject(decoded, {
		idFactory: (prefix: string) => `${prefix}-${nextId += 1}`,
	});

	assert.equal(calls.blockReads, 2);
	assert.strictEqual(converted.sources[0].channels[0], admittedChannels[0]);
	assert.strictEqual(converted.sources[0].channels[1], admittedChannels[1]);
});

test('legacy AUP conversion retains an admitted zero-padded linked channel', async () => {
	const calls = { blockReads: 0 };
	const xml = projectXml([
		wavetrackXml('left.au', 2, ' linked="1" channel="0"'),
		'<wavetrack channel="1"/>',
	]);
	const decoded = await decodeLegacyAupProject(
		projectFile(xml),
		[blockFile('left.au', [0.25, 0.5], calls)],
	);
	const admittedChannels = decoded.tracks[0].clips[0].channels;
	let nextId = 0;
	const converted = convertLegacyAupToProject(decoded, {
		idFactory: (prefix: string) => `${prefix}-${nextId += 1}`,
	});

	assert.equal(calls.blockReads, 1);
	assert.deepEqual([...admittedChannels[1]], [0, 0]);
	assert.strictEqual(converted.sources[0].channels[0], admittedChannels[0]);
	assert.strictEqual(converted.sources[0].channels[1], admittedChannels[1]);
});

function projectXml(wavetracks: string[]): string {
	return `<project rate="44100">${wavetracks.join('')}</project>`;
}

function wavetrackXml(filename: string, frames: number, attributes = '', clipAttributes = ''): string {
	return `<wavetrack${attributes}>
		<waveclip${clipAttributes}><sequence numsamples="${frames}"><waveblock start="0">
			<simpleblockfile filename="${filename}" len="${frames}"/>
		</waveblock></sequence></waveclip>
	</wavetrack>`;
}

function projectFile(xml: string): {
	readonly name: string;
	readonly size: number;
	text(): Promise<string>;
} {
	return {
		name: 'compatibility.aup',
		size: new TextEncoder().encode(xml).byteLength,
		async text() {
			return xml;
		},
	};
}

function blockFile(
	name: string,
	samples: number[],
	calls: { blockReads: number },
): {
	readonly name: string;
	readonly size: number;
	arrayBuffer(): Promise<ArrayBuffer>;
} {
	const bytes = floatAuBlock(samples);
	return {
		name,
		size: bytes.byteLength,
		async arrayBuffer() {
			calls.blockReads += 1;
			return bytes.buffer.slice(
				bytes.byteOffset,
				bytes.byteOffset + bytes.byteLength,
			) as ArrayBuffer;
		},
	};
}

function floatAuBlock(samples: number[]): Uint8Array {
	const bytes = new Uint8Array(24 + samples.length * Float32Array.BYTES_PER_ELEMENT);
	const view = new DataView(bytes.buffer);
	view.setUint32(0, 0x2e736e64, false);
	view.setUint32(4, 24, false);
	view.setUint32(8, samples.length * Float32Array.BYTES_PER_ELEMENT, false);
	view.setUint32(12, 6, false);
	view.setUint32(16, 44_100, false);
	view.setUint32(20, 1, false);
	for (let index = 0; index < samples.length; index += 1) {
		view.setFloat32(24 + index * Float32Array.BYTES_PER_ELEMENT, samples[index], false);
	}
	return bytes;
}
