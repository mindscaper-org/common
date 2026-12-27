/* SPDX-License-Identifier: AGPL-3.0-only */

import { setLocalizedStatus } from '../../../../../i18n/presentation-message.ts';
import { readTakeCompProjectGroups, type PrepareTakeCompSources, type TakeCompProject } from './take-comp-project.ts';
import { rollbackTakeCompSource } from './take-comp-flatten-rollback.ts';
import type { TakeCompDocumentGroup } from '../../../../take-comp-document-v17.ts';
import type { EngineChunkSourceInput, EngineSourceBufferInput } from '../../../../engine/public-api.ts';
import type { EngineProject } from '../../../../engine/types.ts';
import type { DerivedSourceService } from '../derived-audio/derived-source-service.ts';
import type { AudioBufferLike } from '../../../source/source-audio.ts';
import type { DerivedSourceRecord } from '../../track-domain-types.ts';
import {
	EDITOR_PROJECT_TASK_SCOPE,
	type EditorControllerLifetime,
	type EditorProjectToken,
	type EditorTaskScope,
} from '../../../shared/lifecycle.ts';
import type {
	PreparedTakeCompFlatten,
	TakeCompFlattenPublication,
	TakeCompService,
} from './take-comp-service.ts';

const TAKE_COMP_FLATTEN_TASK = 'take-comp-flatten';

export interface TakeCompFlattenServiceDependencies {
	readonly copy?: object;
	readonly lifetime: Pick<EditorControllerLifetime, 'assertActive' | 'startTask'>;
	readonly service: Pick<TakeCompService, 'prepareFlatten' | 'publishFlatten'>;
	readonly derivedSources: Pick<DerivedSourceService, 'persistRenderedMixSource' | 'rollbackDerivedSources'>;
	readonly sourceBuffers: EngineSourceBufferInput;
	readonly sourceChunkProviders: EngineChunkSourceInput;
	readonly prepareSources?: PrepareTakeCompSources;
	getProject(): TakeCompProject;
	editingBlocked(): boolean;
	captureProject(): EditorProjectToken;
	assertProject(token: EditorProjectToken): void;
	createId(prefix: string): string;
	renderSnapshot(
		project: EngineProject,
		options: Readonly<Record<string, unknown>>,
		sourceBuffers: EngineSourceBufferInput,
		signal: AbortSignal,
		chunkSources: EngineChunkSourceInput,
		prepareTimePitchCaches?: boolean,
	): Promise<AudioBufferLike>;
	renderPublication?(
		preparation: PreparedTakeCompFlatten,
		context: Readonly<{ readonly project: TakeCompProject; readonly signal: AbortSignal }>,
	): Promise<TakeCompFlattenPublication>;
	setStatus?(message: string, state?: string, localization?: import('../../../../../i18n/presentation-message.ts').LocalizedPresentationMessage): void;
}

export interface TakeCompFlattenResult {
	readonly preparation: PreparedTakeCompFlatten;
	readonly publication: TakeCompFlattenPublication;
	readonly commitResult: unknown;
}

/** Exact two-phase take flattening with stale-publication rollback. */
export function createTakeCompFlattenService(dependencies: TakeCompFlattenServiceDependencies) {
	return Object.freeze({ flatten });

	async function flatten(groupId: string): Promise<Readonly<TakeCompFlattenResult>> {
		dependencies.lifetime.assertActive();
		if (dependencies.editingBlocked()) throw new RangeError('Editing is blocked.');
		const project = dependencies.getProject();
		const group = requireWritableGroup(project, groupId);
		const operationId = dependencies.createId('take-flatten-operation');
		const outputId = dependencies.createId('take-flatten-clip');
		const preparation = dependencies.service.prepareFlatten(group.id, operationId, outputId);
		const ownership = Object.freeze({
			project: dependencies.captureProject(),
			task: dependencies.lifetime.startTask(TAKE_COMP_FLATTEN_TASK, { scope: EDITOR_PROJECT_TASK_SCOPE }),
		});
		let derived: DerivedSourceRecord | null = null;
		try {
			if (dependencies.setStatus) setLocalizedStatus(dependencies.setStatus, dependencies.copy ?? {},
				'ui.takeComp.rendering', undefined, undefined, { fallback: 'Rendering take comp' });
			const publication = dependencies.renderPublication
				? await dependencies.renderPublication(preparation, { project, signal: ownership.task.signal })
				: await renderPublication(project, group, preparation, ownership);
			if (!dependencies.renderPublication) derived = publicationRecord(publication);
			assertOwned(ownership);
			const commitResult = dependencies.service.publishFlatten(preparation, publication);
			derived = null;
			if (dependencies.setStatus) setLocalizedStatus(dependencies.setStatus, dependencies.copy ?? {},
				'ui.takeComp.flattened', undefined, 'success', { fallback: 'Take comp flattened' });
			return Object.freeze({ preparation, publication, commitResult });
		} catch (error) {
			if (derived) await rollbackTakeCompSource(dependencies.derivedSources, derived, error);
			throw error;
		} finally {
			ownership.task.finish();
		}
	}

	async function renderPublication(
		project: TakeCompProject,
		group: TakeCompDocumentGroup,
		preparation: PreparedTakeCompFlatten,
		ownership: Readonly<{ project: EditorProjectToken; task: EditorTaskScope }>,
	): Promise<TakeCompFlattenPublication> {
		const { renderTakeCompPublication } = await import('./take-comp-flatten-renderer.ts');
		assertOwned(ownership);
		return renderTakeCompPublication(project, group, preparation, dependencies, ownership.task.signal,
			() => assertOwned(ownership));
	}

	function assertOwned(ownership: Readonly<{ project: EditorProjectToken; task: EditorTaskScope }>): void {
		ownership.task.assertCurrent();
		dependencies.assertProject(ownership.project);
	}
}

function requireWritableGroup(project: TakeCompProject, groupId: string): TakeCompDocumentGroup {
	const group = readTakeCompProjectGroups(project).find((candidate) => candidate.id === groupId);
	if (!group) throw new ReferenceError(`Unknown take group: ${groupId}.`);
	const track = project.tracks.find((candidate) => candidate.id === group.trackId);
	if (!track) throw new ReferenceError(`Unknown take group track: ${group.trackId}.`);
	if (track.locked === true) throw new RangeError(`Track ${track.id} is locked.`);
	return group;
}

function publicationRecord(publication: TakeCompFlattenPublication): DerivedSourceRecord {
	return {
		source: publication.source as unknown as DerivedSourceRecord['source'],
		buffer: null,
		channels: null,
	};
}
