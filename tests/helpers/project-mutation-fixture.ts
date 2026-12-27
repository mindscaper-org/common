/* SPDX-License-Identifier: AGPL-3.0-only */

import type { HistoryOperationMetadata } from '../../src/common/editor/controller/document/internal/history-operation-metadata.ts';
import type { AudioEditorCommand } from '../../src/common/editor/commands/protocol.ts';
import { snapshotInertEditorCommand } from '../../src/common/editor/commands/editor-command-snapshot.ts';
import {
	createProjectMutationService,
	type MutationHistory,
	type MutationProject,
} from '../../src/common/editor/controller/document/project-mutation-service.ts';

interface TestTrack {
	readonly id: string;
	readonly type: string;
}

export interface TestProject extends MutationProject<TestTrack> {
	readonly revision: number;
	readonly clips: readonly Readonly<{ id: string }>[];
}

export interface TestHistory extends MutationHistory<TestProject> {
	readonly undo: readonly string[];
	readonly undoStack?: readonly Readonly<{ project: TestProject }>[];
}

export interface TestRouting {
	readonly routes: Readonly<Record<string, unknown>>;
}

interface FixtureOverrides {
	readonly macroHistory?: false;
	readonly collapseHistory?: (history: TestHistory, depth: number, command: HistoryOperationMetadata) => TestHistory;
	readonly rollbackHistory?: (history: TestHistory, depth: number) => TestHistory;
	readonly project?: TestProject;
	readonly readOnly?: boolean;
	readonly selectedTrackId?: string | null;
	readonly selectedClipId?: string | null;
	readonly routing?: TestRouting;
	readonly playing?: boolean;
	readonly playheadFrame?: () => number | null | undefined;
	readonly seekPlayhead?: (frame: number) => number | null | undefined;
	readonly hasTimePitch?: boolean;
	readonly getProject?: () => TestProject | null;
	readonly setProject?: (project: TestProject | null) => void;
	readonly getHistory?: () => TestHistory;
	readonly setHistory?: (history: TestHistory) => void;
	readonly executeHistory?: (
		history: TestHistory, command: AudioEditorCommand, options?: Readonly<{ playheadFrame?: number }>,
	) => TestHistory;
	readonly applyCommand?: (project: TestProject, command: AudioEditorCommand) => TestProject;
	readonly synchronizeHistory?: (history: TestHistory) => TestHistory;
	readonly compact?: () => void;
	readonly retainClips?: () => void;
	readonly publish?: () => void;
	readonly autosave?: () => boolean;
	readonly flush?: (options?: Readonly<Record<string, unknown>>) => Promise<unknown>;
	readonly normalizeRouting?: (
		routing: TestRouting,
		tracks: readonly Readonly<{ id: string }>[],
	) => TestRouting;
	readonly persistRouting?: () => Promise<unknown>;
	readonly beginPlaybackPreparation?: (project: TestProject) => Promise<unknown>;
	readonly applyPlayback?: (project: TestProject) => Promise<unknown>;
	readonly captureProject?: (projectId: string) => Readonly<{ projectId: string; generation: number }>;
	readonly assertProject?: (token: Readonly<{ projectId: string; generation: number }>) => void;
	readonly handleError?: (error: unknown) => void;
	readonly synchronizeVideoSources?: (options: Readonly<{ restoreHistory?: boolean }>) => PromiseLike<unknown>;
	readonly synchronizeAnnotationFocus?: () => void;
	readonly assertEditingAllowed?: () => void;
	readonly capabilities?: Readonly<{
		audioEffects: boolean; audioRecording: boolean; audioSpectralEditing: boolean;
		audioWarp: boolean; takeComp: boolean; timelineAnnotations: boolean;
		videoEffects: boolean; videoGeometry?: boolean; trackFolders: boolean;
	}>;
}

export function mutationFixture(overrides: FixtureOverrides = {}) {
	let project = overrides.project || projectFixture(1);
	let history: TestHistory = { present: project, undo: [] };
	const state = {
		readOnly: overrides.readOnly || false,
		projectActivationPending: false,
		history,
		selectedTrackId: overrides.selectedTrackId ?? null,
		selectedClipId: overrides.selectedClipId ?? null,
		projectBinPreview: null,
		recordingRouting: overrides.routing || { routes: {} },
		recordingRouteHealth: {} as Record<string, string>,
	};
	const getHistory = overrides.getHistory || (() => history);
	const setHistory = overrides.setHistory || ((value: TestHistory) => { history = value; state.history = value; });
	const getProject = overrides.getProject || (() => project);
	const setProject = overrides.setProject || ((value: TestProject | null) => { if (value) project = value; });
	const service = createProjectMutationService<TestProject, TestHistory, Readonly<{ projectId: string; generation: number }>>({
		lifetime: {
			capture: () => ({ generation: 1 }),
			assertActive: () => undefined,
		},
		state,
		productName: 'Test editor',
		capabilities: overrides.capabilities || {
			audioEffects: true, audioRecording: true, audioSpectralEditing: true,
			audioWarp: true, takeComp: true,
			timelineAnnotations: true, videoEffects: true, videoGeometry: true, trackFolders: true,
		},
		projectReadOnlyMessage: 'Project is read-only.',
		assertEditingAllowed: overrides.assertEditingAllowed || (() => undefined),
		getProject,
		setProject,
		getHistory,
		setHistory,
		executeEditorCommand: (value, command, options) => overrides.executeHistory?.(value, snapshotInertEditorCommand(command), options) ?? value,
		applyEditorCommand: overrides.applyCommand || ((value) => value),
		...(overrides.macroHistory === false ? {} : {
			collapseEditorHistory: overrides.collapseHistory
				|| ((value: TestHistory, depth: number) => ({ ...value, undo: value.undo.slice(0, depth).concat('macro') })),
			rollbackEditorHistory: overrides.rollbackHistory
				|| ((value: TestHistory, depth: number) => ({ ...value, undo: value.undo.slice(0, depth) })),
		}),
		retention: {
			compactLiveSourceState: overrides.compact || (() => undefined),
			retainLiveClipIds: overrides.retainClips || (() => undefined),
			synchronizeLiveHistory: overrides.synchronizeHistory || ((value) => value),
		},
		publisher: { publishProjectState: overrides.publish || (() => undefined) },
		saves: {
			scheduleAutosave: overrides.autosave || (() => true),
			flushProject: overrides.flush || (async () => undefined),
		},
		stopProjectBinPreview: () => undefined,
		clearWaveformPcmWindows: () => undefined,
		reconcileRecordingRouting: (tracks) => {
			const normalized = (overrides.normalizeRouting || ((value: TestRouting) => value))(
				state.recordingRouting,
				tracks,
			);
			if (JSON.stringify(normalized) === JSON.stringify(state.recordingRouting)) return false;
			state.recordingRouting = normalized;
			for (const trackId of Object.keys(state.recordingRouteHealth)) {
				if (!normalized.routes[trackId]) delete state.recordingRouteHealth[trackId];
			}
			return true;
		},
		persistRecordingRouting: overrides.persistRouting || (async () => undefined),
		findClip: (value, clipId) => value.clips.find((clip) => clip.id === clipId) || null,
		findTrack: (value, trackId) => value.tracks.find((track) => track.id === trackId) || null,
		synchronizeMicrophoneMeterTarget: () => undefined,
		...(overrides.synchronizeVideoSources ? { synchronizeVideoSources: overrides.synchronizeVideoSources } : {}),
		synchronizeAnnotationFocus: overrides.synchronizeAnnotationFocus || (() => undefined),
		getPlaybackState: () => overrides.playing ? 'playing' : 'stopped',
		...(overrides.playheadFrame ? { getPlayheadFrame: overrides.playheadFrame } : {}),
		...(overrides.seekPlayhead ? { seekPlayhead: overrides.seekPlayhead } : {}),
		projectHasTimePitchClips: () => overrides.hasTimePitch || false,
		beginPlaybackCachePreparation: overrides.beginPlaybackPreparation || (async () => undefined),
		applyProjectToPlaybackEngine: overrides.applyPlayback || (async () => undefined),
		captureProject: overrides.captureProject || ((projectId) => ({ projectId, generation: 1 })),
		assertProject: overrides.assertProject || (() => undefined),
		handleError: overrides.handleError || (() => undefined),
		isExpectedCancellation: (error) => error instanceof Error && error.name === 'AbortError',
	});
	return { service, state };
}

export function projectFixture(revision: number): TestProject {
	return {
		id: 'project',
		revision,
		tracks: [{ id: 'track-a', type: 'audio' }],
		clips: [{ id: 'clip-a' }],
	};
}
