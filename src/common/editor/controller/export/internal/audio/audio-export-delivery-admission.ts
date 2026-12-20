/* SPDX-License-Identifier: AGPL-3.0-only */

import { inheritTrackFolderMediaStateProjectionV12, projectTrackFolderMediaStateV12 } from '../../../../track-folder-media-runtime.ts';
import { exportSequenceProject } from '../../../../export-sequence-project.ts';
import { assertSequenceMixerDependencies } from '../../../../export-sequence-mixer.ts';
import { exportReplacementTrackIds } from '../../export-render-project.ts';
import { audioExportSourceInventory } from '../../audio-export-source-inventory.ts';
import type { RuntimeClipProject } from '../../../../runtime-clip-projection.ts';
import {
	assertAudioRenderedFallbackExportSettings,
	projectForAudioRenderedFallbackExport,
} from './audio-rendered-fallback-export.ts';

/** The runtime an audio export admission reads. */
export interface AudioExportAdmissionRuntime {
	// Legacy JavaScript ports are narrowed as their owning services migrate.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	readonly [name: string]: any;
}

type RuntimeValue = AudioExportAdmissionRuntime[string];

export interface AudioExportAdmission {
	readonly canonicalProject: RuntimeValue;
	readonly delivery: RuntimeValue;
	readonly settings: RuntimeValue;
	readonly deliveredProject: RuntimeValue;
	readonly sourceInventory: RuntimeClipProject | null;
	readonly timePitchClipIds?: readonly string[];
	/** Whether the delivered project has any material to render. */
	readonly hasMaterial: boolean;
	/** Whether the render needs local sources the project cannot currently reach. */
	readonly localSourcesMissing: boolean;
}

/**
 * Resolve which project an audio export actually delivers, and whether it can be rendered.
 *
 * Starting an export and deriving a persistent delivery plan ask the same five questions in
 * the same order, and answered them separately until they shared this. They still differ in
 * what they do with a "no" — one returns quietly where the other throws — so the two refusal
 * conditions are reported rather than raised here.
 */
export function admitAudioExportDelivery(
	runtime: AudioExportAdmissionRuntime,
	requestedSettings: RuntimeValue,
): AudioExportAdmission {
	const { getProject, hasMissingTimelineSources, normalizeExportSettings, playbackProjects } = runtime;
	const canonicalProject = getProject();
	const settings = normalizeExportSettings(requestedSettings || {});
	const delivery = projectForAudioRenderedFallbackExport(canonicalProject, playbackProjects, {
		useEditableClips: settings.mode === 'clips',
	});
	const mediaProject = projectTrackFolderMediaStateV12(delivery.project);
	const masteringOwner = settings.masteringSequenceId == null ? undefined : mediaProject.masteringSequences?.find(
		(sequence: Readonly<{ id: string; sequenceId: string }>) => sequence.id === settings.masteringSequenceId,
	)?.sequenceId;
	// Subsequent render/engine projections must keep the order's owning timeline.
	const sequenceProject = masteringOwner ? { ...mediaProject, primarySequenceId: masteringOwner } : mediaProject;
	const deliveredProject = inheritTrackFolderMediaStateProjectionV12(mediaProject,
		exportSequenceProject(sequenceProject, undefined, exportReplacementTrackIds(delivery)));
	assertSequenceMixerDependencies(sequenceProject, new Set(deliveredProject.tracks.map((track: Readonly<{ id: string }>) => track.id)));
	assertAudioRenderedFallbackExportSettings(delivery, settings);
	// A verified full-mix fallback renders alone. Track fallbacks still mix native lanes.
	const sources = delivery.audioRenderedFallback?.role === 'project-audio-mix-v1'
		? null : audioExportSourceInventory(deliveredProject, settings);
	const sourceInventory = sources?.inventory ?? null;
	return Object.freeze({
		canonicalProject,
		delivery,
		settings,
		deliveredProject,
		hasMaterial: Boolean(deliveredProject.clips.length),
		sourceInventory,
		timePitchClipIds: sources?.timePitchClipIds,
		localSourcesMissing: sourceInventory !== null && Boolean(hasMissingTimelineSources(sourceInventory)),
	});
}
