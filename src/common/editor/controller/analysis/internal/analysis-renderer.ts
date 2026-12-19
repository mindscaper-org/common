/* SPDX-License-Identifier: AGPL-3.0-only */

import type { ParameterAddress } from '../../../parameter-address.ts';
import { createLocalizedError } from '../../../../i18n/presentation-message.ts';
import type { AnalysisAudioBuffer, AnalysisRange } from '../analysis-service.ts';
import { projectAnalysisTrackDetectors } from './analysis-track-detectors.ts';
import { projectTrackFolderMediaStateV12, inheritTrackFolderMediaStateProjectionV12 } from '../../../track-folder-media-runtime.ts';
import { projectAnalysisMasterRangeInputs, projectAnalysisTrackInputs, type AnalysisRenderClip, type AnalysisSourceInventory } from './analysis-track-inputs.ts';

/** Group, send and cue strips gate audibility exactly like tracks do. */
export interface AnalysisRenderMixerStrip {
	readonly mute?: boolean;
	readonly solo?: boolean;
}

export interface AnalysisRenderMixer {
	readonly groups?: readonly AnalysisRenderMixerStrip[];
	readonly sends?: readonly AnalysisRenderMixerStrip[];
	readonly cues?: readonly AnalysisRenderMixerStrip[];
}

export interface AnalysisRenderProject extends Readonly<Record<string, unknown>> {
	readonly tracks: readonly Readonly<{ id: string; type: string; mute?: boolean; solo?: boolean; clipIds?: readonly string[] }>[];
	readonly clips?: readonly AnalysisRenderClip[];
	readonly sources?: AnalysisSourceInventory['sources'];
	readonly sampleRate?: number;
	readonly master: unknown;
	readonly automationLanes?: readonly Readonly<{ readonly address: ParameterAddress }>[];
	readonly mixer?: AnalysisRenderMixer;
}

export interface AnalysisRenderDependencies<Project extends AnalysisRenderProject, Buffers> {
	readonly getProject: () => Project;
	readonly getSelectedTrackId: () => string | null;
	readonly cloneProject: (project: Project) => Project;
	readonly projectSampleRate: () => number;
	readonly hasMissingTimelineSources: (inventory?: AnalysisSourceInventory) => boolean;
	readonly sourceBuffers: Buffers;
	readonly copy: Readonly<{ localSourcesMissing: string; audioTrackRequired: string; analysisScopeInvalid: string }>;
	readonly renderSnapshot: (
		project: Project,
		options: AnalysisRange & { readonly includeTail: false; readonly preRollFrames: number; readonly timePitchClipIds?: readonly string[] },
		buffers: Buffers,
		signal: AbortSignal | null,
	) => Promise<AnalysisAudioBuffer>;
}

const audibleStrips = <Strip extends AnalysisRenderMixerStrip>(strips: readonly Strip[]): Strip[] =>
	strips.map((strip) => ({ ...strip, mute: false, solo: false }));

/**
 * A soloed or muted bus gates the whole mix, so isolating one track means neutralizing the mixer
 * strips as well; routing, gain, pan and bus effects stay exactly as the document authored them.
 */
function isolateMixer(mixer: AnalysisRenderMixer): AnalysisRenderMixer {
	return { ...mixer,
		...(mixer.groups ? { groups: audibleStrips(mixer.groups) } : {}),
		...(mixer.sends ? { sends: audibleStrips(mixer.sends) } : {}),
		...(mixer.cues ? { cues: audibleStrips(mixer.cues) } : {}),
	};
}

/** Render the selected mix on a detached document; analysis never authors mixer state. */
export function createAnalysisRenderer<Project extends AnalysisRenderProject, Buffers>(
	dependencies: AnalysisRenderDependencies<Project, Buffers>,
) {
	const assertSourcesAvailable = (inventory?: AnalysisSourceInventory): void => {
		if (dependencies.hasMissingTimelineSources(inventory)) throw createLocalizedError(Error, dependencies.copy, 'localSourcesMissing');
	};
	return async (
		scope: string,
		range: AnalysisRange,
		signal: AbortSignal | null = null,
		selectedTrackId: string | null = dependencies.getSelectedTrackId(),
	): Promise<AnalysisAudioBuffer> => {
		const project = dependencies.getProject();
		const masterInputs = scope === 'master' ? projectAnalysisMasterRangeInputs(project, range.endFrame) : null;
		if (scope === 'master') assertSourcesAvailable(masterInputs?.inventory);
		let snapshot = dependencies.cloneProject(project);
		if (scope === 'track') {
			const selected = snapshot.tracks.find((track) => track.id === selectedTrackId);
			if (!selected || selected.type !== 'audio') throw createLocalizedError(Error, dependencies.copy, 'audioTrackRequired');
			// Resolve ancestry once, before the isolated target overrides audibility.
			const inherited = projectTrackFolderMediaStateV12(snapshot);
			const detectors = projectAnalysisTrackDetectors(inherited, selected.id);
			const isolated = detectors?.project ?? { ...inherited,
				tracks: inherited.tracks.map((track) => track.type === 'audio'
					? { ...track, mute: track.id !== selected.id, solo: false } : track),
				master: { gain: 1, effects: [] },
				...(inherited.automationLanes ? { automationLanes: inherited.automationLanes.filter(({ address }) =>
					address.kind === 'edge' || (address.strip.kind !== 'master'
						&& !(address.kind === 'strip' && address.parameterId === 'mute'))) } : {}),
				...(inherited.mixer ? { mixer: isolateMixer(inherited.mixer) } : {}),
			};
			const inputs = projectAnalysisTrackInputs(isolated, detectors?.requiredTrackIds ?? new Set([selected.id]), range.endFrame);
			assertSourcesAvailable(inputs?.inventory);
			snapshot = inheritTrackFolderMediaStateProjectionV12(inherited, inputs?.project ?? isolated);
		} else if (scope !== 'master') throw createLocalizedError(RangeError, dependencies.copy, 'analysisScopeInvalid');
		return dependencies.renderSnapshot(snapshot, {
			startFrame: range.startFrame, endFrame: range.endFrame, includeTail: false,
			preRollFrames: Math.min(range.startFrame, dependencies.projectSampleRate() * 10),
			...(masterInputs ? { timePitchClipIds: masterInputs.cacheClipIds } : {}),
		}, dependencies.sourceBuffers, signal);
	};
}
