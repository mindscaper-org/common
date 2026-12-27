/* SPDX-License-Identifier: AGPL-3.0-only */

import type { CommandObject } from '../../../../commands/protocol.ts';
import { createAudioPreviewProject } from '../../../../engine/audio-preview-project.ts';
import type { EngineProject } from '../../../../engine/types.ts';
import { createAudioClip, createAudioSource } from '../../../../project-media-factory.ts';
import { loadSourceProvenanceDerivation } from '../../../../source-provenance-derivation-loader.ts';
import type { TakeCompDocumentGroup, TakeCompDocumentTake } from '../../../../take-comp-document-v17.ts';
import type { TakeCompFlattenTakeSegment } from '../../../../take-comp-domain.ts';
import { findControllerSource } from '../../track-domain-types.ts';
import type { TakeCompFlattenServiceDependencies } from './take-comp-flatten-service.ts';
import type { TakeCompProject } from './take-comp-project.ts';
import type { PreparedTakeCompFlatten, TakeCompFlattenPublication } from './take-comp-service.ts';

type RendererDependencies = Pick<TakeCompFlattenServiceDependencies,
	'createId' | 'derivedSources' | 'prepareSources' | 'renderSnapshot' | 'sourceBuffers' | 'sourceChunkProviders'>;

export async function renderTakeCompPublication(
	project: TakeCompProject,
	group: TakeCompDocumentGroup,
	preparation: PreparedTakeCompFlatten,
	dependencies: RendererDependencies,
	signal: AbortSignal,
	assertCurrent: () => void,
): Promise<TakeCompFlattenPublication> {
	const renderProject = flattenRenderProject(project, group, preparation, dependencies.createId);
	const sourceIds = (renderProject.sources ?? []).map(({ id }) => String(id));
	const audioSources = sourceIds.map((id) => {
		const source = findControllerSource(project, id);
		if (!source) throw new RangeError(`Take comp flatten requires a PCM source: ${id}.`);
		return source;
	});
	const inputs = dependencies.prepareSources ? await dependencies.prepareSources(sourceIds, {
		signal,
		assertCurrent,
	}) : null;
	assertCurrent();
	const rendered = await dependencies.renderSnapshot(renderProject, {
		startFrame: preparation.renderPlan.startSample,
		endFrame: preparation.renderPlan.endSample,
		outputFrames: preparation.renderPlan.endSample - preparation.renderPlan.startSample,
		includeMaster: false,
		includeTrackPan: false,
		respectMuteSolo: false,
	}, inputs?.sourceBuffers ?? dependencies.sourceBuffers, signal, inputs?.chunkSources ?? dependencies.sourceChunkProviders, false);
	assertCurrent();
	const duration = preparation.renderPlan.endSample - preparation.renderPlan.startSample;
	if (rendered.length !== duration || rendered.sampleRate !== project.sampleRate) {
		throw new RangeError('Flatten renderer returned an inexact take group extent.');
	}
	const { deriveSourceProvenanceForIds } = await loadSourceProvenanceDerivation();
	assertCurrent();
	const provenance = deriveSourceProvenanceForIds(
		audioSources, sourceIds,
	);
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
				timelineStartFrame: preparation.renderPlan.startSample,
				durationFrames: duration,
				sourceStartFrame: 0,
				sourceDurationFrames: duration,
			})),
		});
	} catch (error) {
		await dependencies.derivedSources.rollbackDerivedSources([record]);
		throw error;
	}
}

function flattenRenderProject(
	project: TakeCompProject,
	group: TakeCompDocumentGroup,
	preparation: PreparedTakeCompFlatten,
	createId: (prefix: string) => string,
): EngineProject {
	const takeById = new Map(group.takes.map((take) => [take.id, take]));
	const clips: Readonly<Record<string, unknown>>[] = [];
	const sourceIds = new Set<string>();
	for (const segment of preparation.renderPlan.segments) {
		if (segment.kind === 'silence') continue;
		const take = requireTake(takeById, segment.takeId);
		clips.push(flattenSegmentClip(segment, take, createId('take-flatten-render-clip')));
		sourceIds.add(take.sourceId);
	}
	const sources = project.sources.filter(({ id }) => sourceIds.has(String(id)));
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
	return createAudioPreviewProject({
		title: 'Take comp render',
		sampleRate: project.sampleRate,
		masterChannels: sources.length ? Math.max(...sources.map(source => Number(source.channelCount))) : 2,
		sources,
		clips,
		tracks: [track],
	});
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
