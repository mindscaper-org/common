/* SPDX-License-Identifier: AGPL-3.0-only */

import type { CommandObject } from '../../../../commands/protocol.ts';
import { createAudioPreviewProject } from '../../../../engine/audio-preview-project.ts';
import type { EngineProject } from '../../../../engine/types.ts';
import { createAudioClip, createAudioSource } from '../../../../project-media-factory.ts';
import { loadSourceProvenanceDerivation } from '../../../../source-provenance-derivation-loader.ts';
import type { TakeCompDocumentGroup, TakeCompDocumentTake } from '../../../../take-comp-document-v17.ts';
import type { TakeCompFlattenTakeSegment } from '../../../../take-comp-domain.ts';
import { isControllerPcmSource, type ControllerSource } from '../../track-domain-types.ts';
import { rollbackTakeCompSource } from './take-comp-flatten-rollback.ts';
import type { TakeCompFlattenServiceDependencies } from './take-comp-flatten-service.ts';
import type { TakeCompProject } from './take-comp-project.ts';
import type { PreparedTakeCompFlatten, TakeCompFlattenPublication } from './take-comp-service.ts';

type RendererDependencies = Pick<TakeCompFlattenServiceDependencies,
	'createId' | 'derivedSources' | 'prepareSources' | 'renderSnapshot' | 'sourceBuffers' | 'sourceChunkProviders'>;

export async function renderTakeCompPublication(
	project: TakeCompProject,
	preparation: PreparedTakeCompFlatten,
	dependencies: RendererDependencies,
	signal: AbortSignal,
	assertCurrent: () => void,
): Promise<TakeCompFlattenPublication> {
	const group = preparation.documentSnapshot;
	const { renderProject, sources } = flattenRenderProject(project, group, preparation, dependencies.createId);
	const inputs = dependencies.prepareSources ? await dependencies.prepareSources(sources.map(({ id }) => id), {
		signal,
		assertCurrent,
	}) : null;
	assertCurrent();
	const { startSample, endSample } = preparation.renderPlan;
	const duration = endSample - startSample;
	const rendered = await dependencies.renderSnapshot(renderProject, {
		startFrame: startSample,
		endFrame: endSample,
		outputFrames: duration,
		includeMaster: false,
		includeTrackPan: false,
		respectMuteSolo: false,
	}, inputs?.sourceBuffers ?? dependencies.sourceBuffers, signal, inputs?.chunkSources ?? dependencies.sourceChunkProviders, false);
	assertCurrent();
	if (rendered.length !== duration || rendered.sampleRate !== project.sampleRate) {
		throw new RangeError('Flatten renderer returned an inexact take group extent.');
	}
	const { deriveSourceProvenance } = await loadSourceProvenanceDerivation();
	assertCurrent();
	const provenance = deriveSourceProvenance(sources);
	const record = await dependencies.derivedSources.persistRenderedMixSource(
		rendered,
		`${group.id} — flattened take.wav`,
		provenance,
	);
	try {
		assertCurrent();
		return Object.freeze({
			source: commandObject(createAudioSource(record.source)),
			clip: commandObject(createAudioClip({
				id: preparation.renderPlan.outputId,
				sourceId: record.source.id,
				title: `${group.id} — flattened take`,
				anchor: 'sample',
				timelineStartFrame: startSample,
				durationFrames: duration,
				sourceStartFrame: 0,
				sourceDurationFrames: duration,
			})),
		});
	} catch (error) {
		await rollbackTakeCompSource(dependencies.derivedSources, record, error);
		throw error;
	}
}

function flattenRenderProject(
	project: TakeCompProject,
	group: TakeCompDocumentGroup,
	preparation: PreparedTakeCompFlatten,
	createId: (prefix: string) => string,
): { renderProject: EngineProject; sources: readonly ControllerSource[] } {
	const takeById = new Map(group.takes.map((take) => [take.id, take]));
	const clips: Readonly<Record<string, unknown>>[] = [];
	const sourceIds = new Set<string>();
	for (const segment of preparation.renderPlan.segments) {
		if (segment.kind === 'silence') continue;
		const take = requireTake(takeById, segment.takeId);
		clips.push(flattenSegmentClip(segment, take, createId('take-flatten-render-clip')));
		sourceIds.add(take.sourceId);
	}
	const sources: ControllerSource[] = [];
	let masterChannels = 0;
	for (const source of project.sources) {
		if (!sourceIds.has(source.id)) continue;
		if (!isControllerPcmSource(source)) throw new RangeError(`Take comp flatten requires a PCM source: ${source.id}.`);
		sources.push(source);
		masterChannels = Math.max(masterChannels, source.channelCount);
	}
	const track = {
		id: createId('take-flatten-render-track'),
		name: 'Take comp render',
		clipIds: clips.map(({ id }) => id),
		armed: false,
		effects: [],
		gain: 1,
		pan: 0,
		mute: false,
		solo: false,
	};
	const renderProject = createAudioPreviewProject({
		title: 'Take comp render',
		sampleRate: project.sampleRate,
		masterChannels: masterChannels || 2,
		sources,
		clips,
		tracks: [track],
	});
	return { renderProject, sources };
}

function flattenSegmentClip(
	segment: TakeCompFlattenTakeSegment,
	take: TakeCompDocumentTake,
	id: string,
): Readonly<Record<string, unknown>> {
	const duration = segment.endSample - segment.startSample;
	return {
		id,
		sourceId: take.sourceId,
		title: take.id,
		timelineStartFrame: segment.startSample,
		durationFrames: duration,
		sourceStartFrame: take.sourceStartSample + (segment.startSample - take.startSample),
		sourceDurationFrames: duration,
		groupId: null,
		avLinkId: null,
		binItemId: null,
	};
}

function requireTake(
	takeById: ReadonlyMap<string, TakeCompDocumentTake>,
	takeId: string,
): TakeCompDocumentTake {
	const take = takeById.get(takeId);
	if (!take) throw new ReferenceError(`Unknown take: ${takeId}.`);
	return take;
}

function commandObject(value: object): CommandObject {
	return value as unknown as CommandObject;
}
