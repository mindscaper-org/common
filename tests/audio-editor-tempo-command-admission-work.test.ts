/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { applyEditorCommand } from '../src/common/editor/commands.js';
import type { AudioEditorCommand } from '../src/common/editor/commands/protocol.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { resolveRuntimeProjectProjection } from '../src/common/editor/runtime-clip-projection.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const NOW = '2026-08-14T11:00:00.000Z';

test('held tempo edits skip clip edit signatures and still reflow a musical clip', context => {
	const source = createAudioSource({ id: 'samples', storageKey: 'samples', mimeType: 'audio/wav', frameCount: 48_000,
		channelCount: 1, sampleRate: 48_000, originalSampleRate: 48_000, chunkFrames: 65_536 });
	const tempoMap = { mode: 'musical', events: [
		{ id: 'root-tempo', beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 } },
	] } as const;
	const clips = createFixtureArray(512, (index) => createAudioClip({
		id: `timing-proof-${index}`, sourceId: source.id, anchor: 'sample',
		timelineStartFrame: index * 480, durationFrames: 480, sourceStartFrame: 0, sourceDurationFrames: 480,
	}));
	const musical = createAudioClip({
		id: 'reflow', sourceId: source.id, anchor: 'musical',
		musicalStartBeat: { num: 1, den: 1 }, musicalExtent: 'beat',
		musicalDurationBeats: { num: 1, den: 1 }, sourceDurationFrames: 24_000,
	}, { projectSampleRate: 48_000, tempoMap });
	const base = createCurrentAudioEditorProject({
		now: NOW, tempoMap, sources: [source], clips: [...clips, musical],
		tracks: [createAudioTrack({ id: 'audio', clipIds: [...clips.map(({ id }) => id), musical.id] })],
	});
	const commands: AudioEditorCommand[] = [
		{ type: 'tempo/set', bpm: 60 },
		...createFixtureArray(31, (index) => ({
			type: 'tempo-event/add' as const, event: {
				id: `held-${index}`, beat: { num: index + 3, den: 1 }, bpm: { num: 60, den: 1 },
			},
		})),
	];
	const set = Map.prototype.set;
	let signatures = 0;
	context.mock.method(Map.prototype, 'set', function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
		if (typeof key === 'string' && key.startsWith('timing-proof-')
			&& typeof value === 'string' && value.endsWith('|number:480')) signatures++;
		return set.call(this, key, value);
	});
	const edited = applyEditorCommand(base, { type: 'batch', commands }, { now: NOW });
	assert.equal(signatures, 0);
	assert.equal(edited.tempoMap.events.length, 32);
	assert.equal(edited.revision, base.revision + 1);
	assert.deepEqual(edited.clips, base.clips);
	assert.equal(resolveRuntimeProjectProjection(edited).clips.at(-1)?.timelineStartFrame, 48_000);
	const mixed = applyEditorCommand(edited, { type: 'batch', commands: [
		{ type: 'signature-event/add', event: { id: 'final-meter', bar: 2, numerator: 3, denominator: 4 } },
		{ type: 'clip/move', clipId: 'timing-proof-0', timelineStartFrame: 260_000 },
	] }, { now: NOW });
	assert.equal(mixed.clips.find(({ id }) => id === 'timing-proof-0')?.timelineStartFrame, 260_000);
	assert.equal(signatures, clips.length);
});
