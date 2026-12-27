/* SPDX-License-Identifier: AGPL-3.0-only */

import type { CommandObject } from '../../src/common/editor/commands/protocol.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../../src/common/editor/project-media-factory.ts';
import { createAudioEditorProjectV17, type AudioEditorProjectV17 } from '../../src/common/editor/project-v17.ts';

export const TAKE_COMMAND_NOW = '2026-08-12T12:00:00.000Z';

export function takeCommandGroup(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: 'group-a', sequenceId: 'main-sequence', trackId: 'track-a',
		startSample: 100, endSample: 500,
		laneOrder: ['lane-a', 'lane-b'],
		lanes: [{ id: 'lane-a' }, { id: 'lane-b' }],
		takes: [
			{
				id: 'take-a', laneId: 'lane-a', sourceId: 'source-a',
				startSample: 100, endSample: 500, sourceStartSample: 0,
			},
			{
				id: 'take-b', laneId: 'lane-b', sourceId: 'source-b',
				startSample: 100, endSample: 500, sourceStartSample: 25,
			},
		],
		compRegions: [{
			id: 'original', takeId: 'take-a', startSample: 100, endSample: 500,
		}],
		...overrides,
	};
}

export function takeCommandProject(takeGroups: readonly unknown[] = [takeCommandGroup()], locked = false): AudioEditorProjectV17 {
	return createAudioEditorProjectV17({
		id: 'take-command-project', title: 'Take command project', now: TAKE_COMMAND_NOW,
		sources: [
			createAudioSource({
				id: 'source-a', storageKey: 'source-a', name: 'Take A',
				frameCount: 1_000, channelCount: 1, sampleRate: 48_000,
			}),
			createAudioSource({
				id: 'source-b', storageKey: 'source-b', name: 'Take B',
				frameCount: 1_000, channelCount: 1, sampleRate: 48_000,
			}),
		],
		tracks: [createAudioTrack({ id: 'track-a', name: 'Vocal', clipIds: [], locked })],
		sequences: [{ id: 'main-sequence', trackIds: ['track-a'] }],
		primarySequenceId: 'main-sequence',
		takeGroups,
	});
}

export function flattenPublication(): { source: CommandObject; clip: CommandObject } {
	const source = createAudioSource({
		id: 'flat-source', storageKey: 'flat-source', name: 'Flattened comp',
		frameCount: 400, channelCount: 1, sampleRate: 48_000,
	});
	const clip = createAudioClip({
		id: 'flat-clip', sourceId: 'flat-source', kind: 'audio', anchor: 'sample',
		timelineStartFrame: 100, durationFrames: 400,
		sourceStartFrame: 0, sourceDurationFrames: 400,
	});
	return { source: commandObject(source), clip: commandObject(clip) };
}

export function commandObject(value: object): CommandObject {
	return value as unknown as CommandObject;
}
