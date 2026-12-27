/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	applyEditorCommand,
	createClipboardDescriptor,
	preparePasteCommand,
} from '../src/common/editor/commands.js';
import {
	collectAudioEditorClipboardSourceIds,
	normalizeAudioEditorClipboardDescriptor,
} from '../src/common/editor/commands/clipboard-codec.ts';
import type { AudioEditorClipboard, AudioEditorCommand } from '../src/common/editor/commands/protocol.ts';
import {
	normalizeTakeCompClipboardGroups,
	prepareTakeCompClipboardPasteIds,
	stageTakeCompClipboardPaste,
} from '../src/common/editor/commands/take-comp-clipboard.ts';
import {
	createAudioClip,
	createAudioSource,
	createAudioTrack,
} from '../src/common/editor/project-media-factory.ts';
import { createAudioEditorProjectV17 } from '../src/common/editor/project-v17.ts';
import { createAudioEditorSessionClipboard } from '../src/common/editor/session-clipboard-codec.ts';

const NOW = '2026-08-12T12:00:00.000Z';

function project() {
	return createAudioEditorProjectV17({
		id: 'take-clipboard-project', title: 'Take clipboard project', now: NOW,
		sources: [
			createAudioSource({
				id: 'take-source-a', storageKey: 'take-source-a', name: 'Take A',
				frameCount: 2_000, channelCount: 1, sampleRate: 48_000,
			}),
			createAudioSource({
				id: 'take-source-b', storageKey: 'take-source-b', name: 'Take B',
				frameCount: 2_000, channelCount: 1, sampleRate: 48_000,
			}),
			createAudioSource({
				id: 'plain-source', storageKey: 'plain-source', name: 'Plain clip',
				frameCount: 2_000, channelCount: 1, sampleRate: 48_000,
			}),
		],
		tracks: [createAudioTrack({ id: 'track-a', name: 'Vocal', clipIds: [] })],
		sequences: [{ id: 'main-sequence', trackIds: ['track-a'] }],
		primarySequenceId: 'main-sequence',
		takeGroups: [{
			id: 'group-a', sequenceId: 'main-sequence', trackId: 'track-a',
			startSample: 100, endSample: 500,
			laneOrder: ['lane-a', 'lane-b'],
			lanes: [{ id: 'lane-a' }, { id: 'lane-b' }],
			takes: [
				{
					id: 'take-a', laneId: 'lane-a', sourceId: 'take-source-a',
					startSample: 100, endSample: 500, sourceStartSample: 10,
				},
				{
					id: 'take-b', laneId: 'lane-b', sourceId: 'take-source-b',
					startSample: 125, endSample: 475, sourceStartSample: 20,
				},
			],
			compRegions: [
				{ id: 'region-a', takeId: 'take-a', startSample: 100, endSample: 300 },
				{ id: 'region-b', takeId: 'take-b', startSample: 300, endSample: 475 },
			],
		}],
	});
}

function idFactory() {
	const counts = new Map<string, number>();
	return (prefix = 'id'): string => {
		const count = (counts.get(prefix) || 0) + 1;
		counts.set(prefix, count);
		return `${prefix}-copy-${String(count)}`;
	};
}

test('V17 range copy clips take geometry and retains take-owned session source roots', () => {
	const clipboard = createClipboardDescriptor(project(), {
		startFrame: 150, endFrame: 450, trackIds: ['track-a'],
	});
	assert.equal(clipboard.schemaVersion, 4);
	assert.deepEqual(clipboard.takeGroups, [{
		key: 'group-a', sourceSequenceId: 'main-sequence', sourceTrackId: 'track-a',
		startOffsetFrame: 0, endOffsetFrame: 300,
		laneOrder: ['lane-a', 'lane-b'],
		lanes: [{ key: 'lane-a' }, { key: 'lane-b' }],
		takes: [
			{
				key: 'take-a', laneKey: 'lane-a', sourceId: 'take-source-a',
				startOffsetFrame: 0, endOffsetFrame: 300, sourceStartFrame: 60,
			},
			{
				key: 'take-b', laneKey: 'lane-b', sourceId: 'take-source-b',
				startOffsetFrame: 0, endOffsetFrame: 300, sourceStartFrame: 45,
			},
		],
		compRegions: [
			{ key: 'region-a', takeKey: 'take-a', startOffsetFrame: 0, endOffsetFrame: 150 },
			{ key: 'region-b', takeKey: 'take-b', startOffsetFrame: 150, endOffsetFrame: 300 },
		],
	}]);
	assert.deepEqual(collectAudioEditorClipboardSourceIds(clipboard), [
		'take-source-a', 'take-source-b',
	]);
	const session = createAudioEditorSessionClipboard(project(), { descriptor: clipboard });
	assert.deepEqual(session.sources.map(({ id }) => id), ['take-source-a', 'take-source-b']);
});

test('copy keeps the take source offset exact near the timeline sample limit', () => {
	const source = project();
	const group = source.takeGroups[0]!;
	const endSample = Number.MAX_SAFE_INTEGER;
	const startSample = endSample - 3;
	const shifted = createAudioEditorProjectV17({
		...source,
		takeGroups: [{
			...group, startSample, endSample,
			takes: group.takes.map(take => ({ ...take, startSample, endSample, sourceStartSample: 3 })),
			compRegions: [],
		}],
	});
	const copied = createClipboardDescriptor(shifted, {
		startFrame: endSample - 1, endFrame: endSample, trackIds: ['track-a'],
	});
	const [copiedGroup] = normalizeTakeCompClipboardGroups(copied.takeGroups);
	assert.deepEqual(copiedGroup?.takes.map(take => [take.sourceStartFrame, take.endOffsetFrame]), [[5, 1], [5, 1]]);
});

test('one serializable paste restores a canonical, independently identified take graph', () => {
	const source = project();
	const clipboard = createClipboardDescriptor(source, {
		startFrame: 150, endFrame: 450, trackIds: ['track-a'],
	});
	const command = preparePasteCommand(clipboard, {
		atFrame: 600, project: source,
	}, idFactory());
	const pasted = applyEditorCommand(source, command as AudioEditorCommand, { now: NOW });
	assert.equal(pasted.revision, source.revision + 1);
	assert.equal(pasted.takeGroups.length, 2);
	assert.deepEqual(pasted.takeGroups[1], {
		id: 'take-group-copy-1', sequenceId: 'main-sequence', trackId: 'track-a',
		startSample: 600, endSample: 900,
		laneOrder: ['take-lane-copy-1', 'take-lane-copy-2'],
		lanes: [{ id: 'take-lane-copy-1' }, { id: 'take-lane-copy-2' }],
		takes: [
			{
				id: 'take-copy-1', laneId: 'take-lane-copy-1', sourceId: 'take-source-a',
				startSample: 600, endSample: 900, sourceStartSample: 60,
			},
			{
				id: 'take-copy-2', laneId: 'take-lane-copy-2', sourceId: 'take-source-b',
				startSample: 600, endSample: 900, sourceStartSample: 45,
			},
		],
		compRegions: [
			{ id: 'comp-region-copy-1', takeId: 'take-copy-1', startSample: 600, endSample: 750 },
			{ id: 'comp-region-copy-2', takeId: 'take-copy-2', startSample: 750, endSample: 900 },
		],
	});
	assert.deepEqual(source.takeGroups.map(({ id }) => id), ['group-a']);
});

function plainClipClipboard() {
	const base = project();
	const source = {
		...base,
		takeGroups: [],
		clips: [createAudioClip({
			id: 'plain-clip', sourceId: 'plain-source', title: 'Plain clip',
			timelineStartFrame: 0, durationFrames: 100,
			sourceStartFrame: 0, sourceDurationFrames: 100,
		})],
		tracks: base.tracks.map((track) => ({ ...track, clipIds: ['plain-clip'] })),
	};
	return createClipboardDescriptor(source, {
		startFrame: 0, endFrame: 100, trackIds: ['track-a'],
	});
}

test('insert paste shifts a later take graph by the inserted frames without changing its source windows', () => {
	const clipboard = plainClipClipboard();
	assert.deepEqual(clipboard.takeGroups, []);
	const target = project();
	const command = preparePasteCommand(clipboard, {
		atFrame: 100, mode: 'insert-track', project: target,
	}, idFactory());
	const pasted = applyEditorCommand(target, command as AudioEditorCommand, { now: NOW });
	assert.equal(pasted.revision, target.revision + 1);
	assert.deepEqual(pasted.clips.map(({ timelineStartFrame, durationFrames }) => [timelineStartFrame, durationFrames]), [[100, 100]]);
	const group = pasted.takeGroups[0]!;
	assert.deepEqual([group.id, group.startSample, group.endSample], ['group-a', 200, 600]);
	assert.deepEqual(group.laneOrder, ['lane-a', 'lane-b']);
	assert.deepEqual(group.takes.map(({ id, laneId, startSample, endSample, sourceStartSample }) =>
		[id, laneId, startSample, endSample, sourceStartSample]), [
		['take-a', 'lane-a', 200, 600, 10],
		['take-b', 'lane-b', 225, 575, 20],
	]);
	assert.deepEqual(group.compRegions.map(({ id, takeId, startSample, endSample }) => [id, takeId, startSample, endSample]), [
		['region-a', 'take-a', 200, 400],
		['region-b', 'take-b', 400, 575],
	]);
	assert.equal(target.takeGroups[0]!.startSample, 100);
});

test('insert paste after the end of a take graph leaves it at the same samples', () => {
	const target = project();
	const command = preparePasteCommand(plainClipClipboard(), {
		atFrame: 500, mode: 'insert-track', project: target,
	}, idFactory());
	const pasted = applyEditorCommand(target, command as AudioEditorCommand, { now: NOW });
	assert.deepEqual(pasted.takeGroups, target.takeGroups);
	assert.equal(pasted.clips[0]?.timelineStartFrame, 500);
});

test('all-track insert ripples take-only tracks alongside tracks with ordinary clips', () => {
	const base = project();
	const target = createAudioEditorProjectV17({
		...base,
		clips: [createAudioClip({
			id: 'existing', sourceId: 'take-source-a', title: 'Existing',
			timelineStartFrame: 700, durationFrames: 100, sourceStartFrame: 0, sourceDurationFrames: 100,
		})],
		tracks: [...base.tracks, createAudioTrack({ id: 'track-b', name: 'Keys', clipIds: ['existing'] })],
		sequences: [{ id: 'main-sequence', trackIds: ['track-a', 'track-b'] }],
	});
	for (const [mode, expectedCompStart] of [['insert-all', 200], ['insert-track', 100]] as const) {
		const command = preparePasteCommand(plainClipClipboard(), {
			atFrame: 75, mode, project: target, trackMap: { 'track-a': 'track-b' },
		}, idFactory());
		assert.deepEqual(command.collisionTrackIds, ['track-b'], 'the take-only track has no ordinary collision clips');
		const pasted = applyEditorCommand(target, command as AudioEditorCommand, { now: NOW });
		assert.equal(pasted.takeGroups[0]?.startSample, expectedCompStart, mode);
		assert.equal(pasted.clips.find(({ id }) => id === 'existing')?.timelineStartFrame, 800, mode);
	}
});

test('insert paste stages its copied takes together with the displaced take graph', () => {
	const target = project();
	const clipboard = createClipboardDescriptor(target, { startFrame: 100, endFrame: 200, trackIds: ['track-a'] });
	const command = preparePasteCommand(clipboard, {
		atFrame: 100, mode: 'insert-track', project: target,
	}, idFactory());
	const pasted = applyEditorCommand(target, command as AudioEditorCommand, { now: NOW });
	assert.deepEqual(pasted.takeGroups.map(({ id, startSample, endSample }) => [id, startSample, endSample]), [
		['take-group-copy-1', 100, 200],
		['group-a', 200, 600],
	]);
});

test('insert paste cannot cut through a take graph without separate split identities', () => {
	const target = project();
	const clipboard = plainClipClipboard();
	const command = preparePasteCommand(clipboard, {
		atFrame: 250, mode: 'insert-track', project: target,
	}, idFactory());

	assert.throws(
		() => applyEditorCommand(target, command as AudioEditorCommand, { now: NOW }),
		/existing take graph|explicit split identities/iu,
	);
	assert.deepEqual(target.takeGroups.map(({ id, startSample, endSample }) => ({
		id, startSample, endSample,
	})), [{ id: 'group-a', startSample: 100, endSample: 500 }]);
});

test('a take comp is not pasted into a project at another sample rate', () => {
	// A take states no source length of its own: what it reads is defined by its
	// timeline extent. Scaling that extent for another project rate therefore
	// rewrites which audio the comp covers — silently when the scaled span still
	// fits the source, and as an internal "exceeds source bounds" failure of the
	// whole paste when it does not. Conforming the take's media is a larger
	// contract than a paste, so the paste refuses and says what to do instead.
	const target = structuredClone(project()) as unknown as Record<string, unknown>;
	const clipboard = {
		schemaVersion: 4,
		takeGroups: [{
			key: 'group-a', sourceSequenceId: 'main-sequence', sourceTrackId: 'track-a',
			startOffsetFrame: 0, endOffsetFrame: 5,
			laneOrder: ['lane-a'],
			lanes: [{ key: 'lane-a' }],
			takes: [{
				key: 'take-a', laneKey: 'lane-a', sourceId: 'take-source-a',
				startOffsetFrame: 0, endOffsetFrame: 5, sourceStartFrame: 0,
			}],
			compRegions: [
				{ key: 'region-a', takeKey: 'take-a', startOffsetFrame: 0, endOffsetFrame: 3 },
				{ key: 'region-b', takeKey: 'take-a', startOffsetFrame: 3, endOffsetFrame: 5 },
			],
		}],
	} as unknown as AudioEditorClipboard;
	const command: Record<string, unknown> = {};
	prepareTakeCompClipboardPasteIds(clipboard, command, idFactory());
	const before = structuredClone(target.takeGroups);

	assert.throws(() => stageTakeCompClipboardPaste(target, clipboard, command, 1 / 12, {
		placementFrameBySequenceId: new Map([['main-sequence', 600]]),
		insertionSpansByTrackId: new Map(),
	}), /another sample rate/iu);
	assert.deepEqual(target.takeGroups, before, 'the refusal happens before any mutation');

	// At the project's own rate the same paste lands, unscaled.
	const pasted: Record<string, unknown> = {};
	prepareTakeCompClipboardPasteIds(clipboard, pasted, idFactory());
	stageTakeCompClipboardPaste(target, clipboard, pasted, 1, {
		placementFrameBySequenceId: new Map([['main-sequence', 600]]),
		insertionSpansByTrackId: new Map(),
	})();
	assert.deepEqual((target.takeGroups as readonly Record<string, unknown>[])[1], {
		id: 'take-group-copy-1', sequenceId: 'main-sequence', trackId: 'track-a',
		startSample: 600, endSample: 605,
		laneOrder: ['take-lane-copy-1'],
		lanes: [{ id: 'take-lane-copy-1' }],
		takes: [{
			id: 'take-copy-1', laneId: 'take-lane-copy-1', sourceId: 'take-source-a',
			startSample: 600, endSample: 605, sourceStartSample: 0,
		}],
		compRegions: [
			{ id: 'comp-region-copy-1', takeId: 'take-copy-1', startSample: 600, endSample: 603 },
			{ id: 'comp-region-copy-2', takeId: 'take-copy-1', startSample: 603, endSample: 605 },
		],
	});
});

test('V4 normalization is closed, bounded, and refuses incomplete identity authority', () => {
	const clipboard = createClipboardDescriptor(project(), {
		startFrame: 150, endFrame: 450, trackIds: ['track-a'],
	});
	const unknown = structuredClone(clipboard) as unknown as Record<string, unknown>;
	unknown.surprise = true;
	assert.throws(() => normalizeAudioEditorClipboardDescriptor(unknown), /unsupported field|exact fields/iu);

	const dangling = structuredClone(clipboard);
	(dangling.takeGroups?.[0] as unknown as { takes: Array<{ laneKey: string }> }).takes[0]!.laneKey = 'missing';
	assert.throws(
		() => normalizeAudioEditorClipboardDescriptor(dangling),
		/missing take lane|references missing lane/iu,
	);

	const command = preparePasteCommand(clipboard, { atFrame: 600, project: project() }, idFactory());
	delete (command as unknown as { takeIds?: unknown }).takeIds;
	assert.throws(
		() => applyEditorCommand(project(), command as AudioEditorCommand, { now: NOW }),
		/paste\.takeIds/iu,
	);
});
