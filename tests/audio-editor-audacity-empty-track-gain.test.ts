/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createAup3ProjectData } from './aup3-fixture.js';
import {
	audacityXmlAttributes,
	audacityXmlChildren,
	decodeAudacityBinaryXml,
	encodeAudacityBinaryXml,
} from '../src/common/editor/audacity-binary-xml.js';
import { createAup3ProjectDocument } from '../src/common/editor/aup3-profile.ts';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { createAup4EffectsNode } from '../src/common/editor/aup4-effects.js';
import { createAup4ExportPlan } from '../src/common/editor/aup4-export.js';
import { createAup4ProjectTree } from '../src/common/editor/aup4-profile.js';
import { createEffect } from '../src/common/editor/effects.js';

const SAMPLES = [0.25, -0.5];
const xmlChildren = audacityXmlChildren as unknown as (node: unknown, name: string) => { content: unknown[] }[];
const xmlAttributes = audacityXmlAttributes as unknown as (node: unknown, name: string) => { value: unknown }[];

function nativeProject(gain: number, { withClips = false, withRack = false } = {}) {
	const data = createAup3ProjectData({ tracks: [
		{ name: 'Healthy', samples: SAMPLES },
		{ name: 'Imported fader', gain, ...(withClips ? { clips: [{ samples: [0.125], offset: 1 }] } : {}) },
	] });
	const { root } = decodeAudacityBinaryXml(data.dictionary, data.document);
	if (withRack) xmlChildren(root, 'wavetrack')[1]!.content.push({ kind: 'node',
		node: createAup4EffectsNode([createEffect('audacity-compressor', { id: 'imported-compressor' })]),
	});
	let nextId = 0;
	return decodeAudacityProjectTree(root, async (id: number) => {
		const block = data.sampleBlocks.find((entry: { id: number }) => entry.id === id);
		return block ? { samples: new Uint8Array(Float32Array.from(block.samples).buffer), sampleformat: block.sampleFormat } : null;
	}, { idFactory: (prefix: string) => `${prefix}-${++nextId}` });
}

function exportedFaders(project: unknown): readonly unknown[][] {
	const plan = createAup4ExportPlan(project);
	return [createAup3ProjectDocument(plan.project).document, createAup4ProjectTree(plan.project)].map(document => {
		const { dictionary, document: bytes } = encodeAudacityBinaryXml(document);
		const { root } = decodeAudacityBinaryXml(dictionary, bytes);
		return xmlChildren(root, 'wavetrack').map(track => xmlAttributes(track, 'gain').at(-1)?.value);
	});
}

for (const [authoredGain, withRack] of [[5, false], [100, true], [257, false]] as const) test(`an empty Audacity track retains a gain of ${authoredGain} without blocking healthy audio`, async () => {
	const result = await nativeProject(authoredGain, { withRack });
	const [healthy, empty] = result.project.tracks;
	assert.ok(healthy?.type === 'audio' && empty?.type === 'audio');
	assert.equal(result.project.clips.length, 1);
	assert.deepEqual(healthy.clipIds, [result.project.clips[0].id]);
	assert.equal(healthy.gain, 1);
	const samples = result.sources[0]?.channels?.[0];
	assert.ok(samples);
	assert.deepEqual(Array.from(samples), SAMPLES);
	assert.equal(empty.gain, 4);
	assert.deepEqual(empty.clipIds, []);
	assert.equal(empty.effects.length, withRack ? 1 : 0);
	assert.ok(result.compatibilityReport.items.some((item: { code: string; data: { authoredGain?: number; trackGain?: number } }) =>
		item.code === 'TRACK_FADER_GAIN_CONVERTED' && item.data.authoredGain === authoredGain && item.data.trackGain === 4));
	assert.deepEqual(exportedFaders(result.project), [[1, authoredGain], [1, authoredGain]]);
	assert.deepEqual(exportedFaders({ ...result.project, tracks: [healthy, { ...empty, gain: 2 }] }), [[1, 2], [1, 2]]);
	assert.deepEqual(exportedFaders({ ...result.project, tracks: [{ ...healthy, clipIds: [] }, { ...empty, clipIds: healthy.clipIds }] }),
		[[1, 4], [1, 4]]);
});

test('playable Audacity tracks use gain-only groups when clip gain cannot retain their fader', async () => {
	const playing = await nativeProject(5, { withClips: true });
	assert.equal(playing.project.tracks[1].gain, 4);
	assert.equal(playing.project.clips[1].gain, 1.25);
	assert.deepEqual(exportedFaders(playing.project), [[1, 4], [1, 4]]);
	const larger = await nativeProject(100, { withClips: true });
	assert.equal(larger.project.tracks[1]?.gain, 4);
	assert.equal(larger.project.clips[1]?.gain, 1);
	assert.equal(larger.project.mixer.groups[0]?.gain, 4);
	assert.deepEqual(exportedFaders(larger.project), [[1, 100], [1, 100]]);
	const rack = await nativeProject(5, { withClips: true, withRack: true });
	assert.equal(rack.project.tracks[1]?.gain, 4);
	assert.equal(rack.project.clips[1]?.gain, 1);
	assert.equal(rack.project.mixer.groups[0]?.gain, 1.25);
	assert.deepEqual(exportedFaders(rack.project), [[1, 5], [1, 5]]);
});
