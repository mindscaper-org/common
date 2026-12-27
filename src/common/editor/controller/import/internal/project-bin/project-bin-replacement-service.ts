/* SPDX-License-Identifier: AGPL-3.0-only */

import { createLocalizedError } from '../../../../../i18n/presentation-message.ts';
import { PROJECT_BIN_COPY_BY_LOCALE } from '../../../../../i18n/project-bin-copy.js';
import { hasProjectBinMediaAuthority } from '../../../../project-schema-version.ts';

import { createAddSourceCommand } from '../../../../commands/factories.ts';
import { admitsInterchangeAudioBinding, interchangeOriginalChannelSelection, unboundTimelineAudioSource } from '../../../../interchange-audio-binding.ts';
import { readMidiClip } from '../../../../midi-model.ts';
import { acquireVideoTimingIndex, registeredVideoTimingIndex } from '../../../../video-source-time.ts';
import type { AudioEditorCommand, CommandObject } from '../../../../commands/protocol.ts';
import type { CommitSelection, ProjectChangedOptions } from '../../../document/project-mutation-service.ts';
import type { ImportBusyClaim } from '../../../shared/import-busy-state.ts';
import {
	isCurrentAssertion,
	type EditorControllerLifetime,
	type EditorProjectToken,
	type EditorTaskScope,
} from '../../../shared/lifecycle.ts';
import {
	findProjectBinClip,
	findProjectBinSource,
	projectBinClips,
	projectBinMediaKind,
	type ProjectBinClip,
	type ProjectBinMediaKind,
	type ProjectBinCopy,
	type ProjectBinDocumentSnapshot,
	type ProjectBinImportResult,
	type ProjectBinProject,
	type ProjectBinReplacementEntry,
	type ProjectBinReplacementPreparation,
	type ProjectBinReplacementShortfallMode,
	type ProjectBinSource,
} from '../../project-bin-types.ts';
import { projectBinReplacementShortensClip } from './project-bin-runtime.ts';
import { claimProtectedSources } from '../protected-source-claims.ts';
import { replacementSelectionChange } from './project-bin-replacement-selection.ts';
import type { InterchangeOriginalChannelImport } from '../interchange/import-interchange-original-channels.ts';

const PROJECT_BIN_REPLACEMENT_TASK = 'project-bin-replacement';
type ReplacementTarget = 'unbound-timeline-audio';

interface ReplacementStage {
	readonly projectId: string;
	readonly baseProject: ProjectBinProject;
	readonly clipId: string;
	readonly target: ReplacementTarget | undefined;
	readonly replacements: readonly ProjectBinReplacementEntry[];
	readonly sources: readonly ProjectBinSource[];
	readonly templates: readonly ProjectBinClip[];
	readonly releaseClaims: () => void;
}

interface ReplacementImport {
	readonly checkpoint: ProjectBinDocumentSnapshot;
	readonly clips: readonly ProjectBinClip[];
	readonly sources: readonly ProjectBinSource[];
}

export interface ProjectBinStoragePort {
	deleteSource(sourceId: string): Promise<unknown>;
	deleteMediaAsset?(sourceId: string): Promise<unknown>;
}

export interface ProjectBinCachePort {
	delete(sourceId: string): boolean;
}

export interface ProjectBinChunkProviderCachePort extends Map<string, unknown> {
	drain(): PromiseLike<void> | void;
}

export interface ProjectBinReplacementDependencies {
	readonly lifetime: EditorControllerLifetime;
	readonly copy: Pick<ProjectBinCopy, 'audioClipNotFound' | 'projectBinReplacementIncompatible' | 'interchangeOriginalIncompatible'>;
	/** Shared with project retention so staged imports remain live until settlement. */
	readonly protectedSourceIds: Set<string>;
	readonly sourceBuffers: ProjectBinCachePort;
	readonly sourcePeaks: ProjectBinCachePort;
	readonly missingSourceIds: ProjectBinCachePort;
	readonly store: ProjectBinStoragePort;
	createId(prefix: string): string;
	captureProject(): EditorProjectToken;
	assertProject(token: EditorProjectToken): void;
	getProject(): ProjectBinProject;
	editingBlocked(): boolean;
	commit(command: AudioEditorCommand, selection?: CommitSelection, options?: ProjectChangedOptions): unknown;
	captureActiveDocument(): ProjectBinDocumentSnapshot;
	restoreActiveDocument(snapshot: ProjectBinDocumentSnapshot): void;
	readonly replacementSaves: {
		suspendProject(projectId: string): void;
		resumeProject(projectId: string): void;
		drain(): Promise<unknown>;
	};
	setImporting(importing: boolean): void;
	claimImporting?(): ImportBusyClaim;
	importProjectBinFile(
		file: unknown,
		options: Readonly<{ signal: AbortSignal; onImported(result: ProjectBinImportResult): void; projection?: InterchangeOriginalChannelImport }>,
	): Promise<ProjectBinImportResult | null>;
	replacementApplied?(projectId: string): void;
	awaitVideoSourceActivation?(sourceId: string, options: Readonly<{ signal: AbortSignal }>): Promise<void>;
	updateSelection?(command: Extract<AudioEditorCommand, { type: 'selection/set' }>): unknown;
	setSelectedClipId?(clipId: string | null): void;
	setSelectedTrackId?(trackId: string | null): void;
	projectChanged(): void;
	publish(): void;
	revokeVideoVisual(sourceId: string): PromiseLike<unknown> | unknown;
	retireSourceChunkProvider(sourceId: string): PromiseLike<void> | void;
}

export interface ProjectBinReplacementService {
	prepareProjectBinReplacement(clipId: string, file: unknown, target?: ReplacementTarget): Promise<ProjectBinReplacementPreparation | null>;
	applyProjectBinReplacement(token: string, shortfallMode?: ProjectBinReplacementShortfallMode): string | null;
	cancelProjectBinReplacement(token: string): Promise<boolean>;
	cancelAllProjectBinReplacements(): Promise<void>;
}

export function createProjectBinReplacementService(
	dependencies: ProjectBinReplacementDependencies,
): Readonly<ProjectBinReplacementService> {
	const stages = new Map<string, ReplacementStage>();
	const retiringStages = new Set<Promise<void>>();
	let preparation: Promise<void> | null = null;
	let preparationGeneration = 0;
	const assertCurrent = (task: EditorTaskScope, projectToken: EditorProjectToken): void => {
		task.assertCurrent();
		dependencies.assertProject(projectToken);
	};

	return Object.freeze({
		prepareProjectBinReplacement,
		applyProjectBinReplacement,
		cancelProjectBinReplacement,
		cancelAllProjectBinReplacements,
	});

	async function prepareProjectBinReplacement(clipId: string, file: unknown, target?: ReplacementTarget): Promise<ProjectBinReplacementPreparation | null> {
		dependencies.lifetime.assertActive();
		if (!file || dependencies.editingBlocked()) return null;
		const projectToken = dependencies.captureProject();
		const previous = preparation;
		const generation = ++preparationGeneration;
		let settle!: () => void;
		const settlement = new Promise<void>((resolve) => { settle = resolve; });
		preparation = settlement;
		try {
			if (previous) {
				dependencies.lifetime.cancelTask(PROJECT_BIN_REPLACEMENT_TASK);
				await previous;
				if (generation !== preparationGeneration) {
					throw new DOMException('The editor task was superseded.', 'AbortError');
				}
			}
			return await performPreparation(clipId, file, projectToken, target);
		} finally {
			if (preparation === settlement) preparation = null;
			settle();
		}
	}

	async function performPreparation(
		clipId: string,
		file: unknown,
		projectToken: EditorProjectToken,
		targetMode: ReplacementTarget | undefined,
	): Promise<ProjectBinReplacementPreparation | null> {
		dependencies.lifetime.assertActive();
		dependencies.assertProject(projectToken);
		if (!file || dependencies.editingBlocked()) return null;
		const baseDocument = dependencies.captureActiveDocument();
		const baseProject = baseDocument.project;
		const original = targetMode ? unboundTimelineAudioSource(baseProject, clipId) : null;
		const indices = original ? interchangeOriginalChannelSelection(original) : null;
		const incompatible = () => createLocalizedError(RangeError, dependencies.copy, 'interchangeOriginalIncompatible', undefined,
			{ fallback: PROJECT_BIN_COPY_BY_LOCALE.en.interchangeOriginalIncompatible });
		const target = targetMode ? original && baseProject.clips.find(clip => clip.id === clipId) : findProjectBinClip(baseProject, clipId);
		if (!target) throw createLocalizedError(Error, dependencies.copy, 'audioClipNotFound');
		if (target.kind === 'image') throw new Error('Image items require their image replacement action.');
		const task = dependencies.lifetime.startTask(PROJECT_BIN_REPLACEMENT_TASK);
		let restored = false;
		const admission: { receipt: ReplacementImport | null } = { receipt: null };
		let releaseClaims = (): void => undefined;
		let claimsTransferred = false;
		let saveSuspended = false;
		const importing = dependencies.claimImporting?.();
		if (!importing) dependencies.setImporting(true);
		try {
			// The candidate is temporarily active while its exact video timing is prepared.
			dependencies.replacementSaves.suspendProject(baseProject.id);
			saveSuspended = true;
			dependencies.publish();
			await dependencies.replacementSaves.drain().catch(() => undefined);
			assertCurrent(task, projectToken);
			const result = await dependencies.importProjectBinFile(file, { signal: task.signal, onImported,
				...(indices ? { projection: { indices, incompatible } } : {}) });
			assertCurrent(task, projectToken);
			if (!result) return null;
			const { checkpoint, clips: importedItemClips, sources: importedSources } = admission.receipt ?? recordImport(result);
			assertExactImport(checkpoint);
			const targetItemClips = !original && hasProjectBinMediaAuthority(baseProject)
				? projectBinClips(baseProject).filter((clip) => clip.binItemId === target.binItemId)
				: [target];
			const importedKinds = importedItemClips.map(projectBinMediaKind).sort();
			const targetKinds = targetItemClips.map(projectBinMediaKind).sort();
			for (const source of importedSources) if (!original && source.kind === 'video') {
				await dependencies.awaitVideoSourceActivation?.(source.id, { signal: task.signal });
				assertCurrent(task, projectToken);
				assertExactImport(checkpoint);
				const index = registeredVideoTimingIndex(source);
				if (index) {
					// Restoring the base document retires the temporary visual's timing lease.
					const lease = acquireVideoTimingIndex(source, index);
					const release = releaseClaims;
					releaseClaims = () => { lease.release(); release(); };
				}
			}
			restoreBaseDocument();
			const incompatibleOriginal = original && (!importedSources[0] || readMidiClip(importedItemClips[0])
				|| !admitsInterchangeAudioBinding(baseProject, original, importedSources[0]));
			if (!sameKinds(importedKinds, targetKinds) || importedSources.length !== targetItemClips.length || incompatibleOriginal) {
				await retireImport(importedSources);
				admission.receipt = null;
				assertCurrent(task, projectToken);
				if (original) throw incompatible();
				throw createLocalizedError(Error, { projectBinReplacementIncompatible: dependencies.copy.projectBinReplacementIncompatible
					|| 'The replacement file is not compatible with this Project Bin item.' }, 'projectBinReplacementIncompatible');
			}
			const importedByKind = new Map(importedItemClips.map((clip) => [projectBinMediaKind(clip), clip]));
			const replacements = targetItemClips.map((clip): ProjectBinReplacementEntry => ({
				oldSourceId: clip.sourceId,
				newSourceId: requireImportedKind(importedByKind, projectBinMediaKind(clip)).sourceId,
			}));
			const importedById = new Map(importedSources.map((source) => [source.id, source]));
			const replacementSources = new Map(replacements.map(({ oldSourceId, newSourceId }) => [
				oldSourceId, { oldSource: findProjectBinSource(baseProject, oldSourceId), newSource: importedById.get(newSourceId) },
			]));
			const shortenedClipIds = original ? [] : [...baseProject.clips, ...projectBinClips(baseProject)].filter((clip) => {
				const sourcePair = replacementSources.get(clip.sourceId);
				if (!sourcePair) return false;
				const { oldSource, newSource } = sourcePair;
				return !oldSource || !newSource || projectBinReplacementShortensClip(baseProject, clip, oldSource, newSource);
			}).map((clip) => clip.id);
			const shortenedIds = new Set(shortenedClipIds);
			assertCurrent(task, projectToken);
			const token = dependencies.createId('project-bin-replacement');
			stages.set(token, Object.freeze({
				projectId: baseProject.id,
				baseProject,
				clipId,
				target: targetMode,
				replacements: Object.freeze(replacements),
				sources: Object.freeze(importedSources),
				templates: Object.freeze(importedItemClips),
				releaseClaims,
			}));
			claimsTransferred = true;
			return Object.freeze({
				token,
				requiresChoice: baseProject.clips.some((clip) => shortenedIds.has(clip.id)),
				shortenedClipIds: Object.freeze(shortenedClipIds),
			});
		} finally {
			try {
				if (!restored) settleActiveDocument();
			} finally {
				try {
					if (!claimsTransferred) await retireImport(admission.receipt?.sources ?? []);
				} finally {
					if (!claimsTransferred) releaseClaims();
					resumeProjectSaves();
					task.finish();
				}
			}
		}

		function onImported(result: ProjectBinImportResult): void {
			if (isCurrentAssertion(() => dependencies.assertProject(projectToken))) recordImport(result);
		}
		function recordImport(result: ProjectBinImportResult): ReplacementImport {
			if (admission.receipt) return admission.receipt;
			const checkpoint = dependencies.captureActiveDocument();
			const importedClip = findProjectBinClip(checkpoint.project, result.clipId);
			const clips = importedClip && hasProjectBinMediaAuthority(checkpoint.project)
				? projectBinClips(checkpoint.project).filter((clip) => clip.binItemId === importedClip.binItemId)
				: importedClip ? [importedClip] : [];
			const sources = clips.map((clip) => findProjectBinSource(checkpoint.project, clip.sourceId))
				.filter((source): source is ProjectBinSource => Boolean(source));
			releaseClaims = claimProtectedSources(sources.map(({ id }) => id), dependencies.protectedSourceIds);
			admission.receipt = { checkpoint, clips, sources };
			return admission.receipt;
		}
		function assertExactImport(checkpoint: ProjectBinDocumentSnapshot): void {
			if (!sameDocument(checkpoint, dependencies.captureActiveDocument())) {
				throw new DOMException('The project changed during replacement preparation.', 'AbortError');
			}
		}
		async function retireImport(sources: readonly ProjectBinSource[]): Promise<void> {
			if (!sources.length) return;
			const retained = new Set(dependencies.getProject().sources.map(({ id }) => id));
			await discardImportedReplacement(sources.filter(({ id }) => !retained.has(id)));
		}
		function settleActiveDocument(): void {
			const projectIsCurrent = isCurrentAssertion(() => dependencies.assertProject(projectToken));
			const checkpoint = admission.receipt?.checkpoint;
			if (projectIsCurrent && checkpoint) {
				const latest = dependencies.captureActiveDocument();
				const ownsImported = sameDocument(checkpoint, latest);
				const selection = !ownsImported && dependencies.updateSelection
					? replacementSelectionChange(baseProject, checkpoint, latest) : null;
				if (ownsImported || selection) {
					restoreBaseDocument();
					if (selection && !dependencies.lifetime.inactive) {
						dependencies.updateSelection?.(selection);
						dependencies.setSelectedClipId?.(selection.clipIds?.[0] ?? null);
						dependencies.setSelectedTrackId?.(selection.trackIds?.[0] ?? null);
						dependencies.publish();
					}
					return;
				}
			}
			finishImporting();
			if (projectIsCurrent && !dependencies.lifetime.inactive) {
				dependencies.projectChanged();
				dependencies.publish();
			}
		}
		function restoreBaseDocument(): void {
			dependencies.restoreActiveDocument(baseDocument);
			restored = true;
			finishImporting();
			if (!dependencies.lifetime.inactive) {
				dependencies.projectChanged();
				dependencies.publish();
			}
		}
		function finishImporting(): void {
			resumeProjectSaves();
			if (importing) importing.finish();
			else dependencies.setImporting(false);
		}
		function resumeProjectSaves(): void {
			if (!saveSuspended) return;
			saveSuspended = false;
			dependencies.replacementSaves.resumeProject(baseProject.id);
		}
	}

	function applyProjectBinReplacement(
		token: string,
		shortfallMode: ProjectBinReplacementShortfallMode = 'keep-spacing',
	): string | null {
		dependencies.lifetime.assertActive();
		if (dependencies.editingBlocked()) {
			void cancelProjectBinReplacement(token).catch(() => undefined);
			return null;
		}
		const stage = stages.get(token);
		if (!stage) throw new Error('The staged Project Bin replacement is no longer available.');
		const project = dependencies.getProject();
		if (project !== stage.baseProject || project.id !== stage.projectId) {
			void cancelProjectBinReplacement(token).catch(() => undefined);
			throw new Error('The project changed before the replacement could be applied.');
		}
		const commands: AudioEditorCommand[] = [
			...stage.sources.map((source) => createAddSourceCommand({ ...source })),
			{
				type: 'project-bin/replace-media',
				clipId: stage.clipId,
				...(stage.target ? { target: stage.target } : { templates: stage.templates.map(toCommandObject) }),
				replacements: stage.replacements,
				shortfallMode,
			},
		];
		try { dependencies.commit({ type: 'batch', commands }, undefined, stage.target ? { microfadeNewClips: false } : undefined); }
		catch (error) {
			// A publication listener can fail after commit has already adopted the media.
			try {
				const retained = new Set(dependencies.getProject().sources.map(({ id }) => id));
				void cancelProjectBinReplacement(token, retained).catch(() => undefined);
				if (stage.sources.some(({ id }) => retained.has(id))) dependencies.replacementApplied?.(stage.projectId);
			} catch { /* Leave retirement to the owning session if its document is unavailable. */ }
			throw error;
		}
		stages.delete(token);
		stage.releaseClaims();
		dependencies.replacementApplied?.(stage.projectId);
		return stage.clipId;
	}

	async function cancelProjectBinReplacement(token: string, retained?: ReadonlySet<string>): Promise<boolean> {
		const stage = stages.get(token);
		if (!stage) return false;
		stages.delete(token);
		const unretained = retained ? stage.sources.filter(({ id }) => !retained.has(id)) : stage.sources;
		const retirement = discardImportedReplacement(unretained, stage.releaseClaims);
		retiringStages.add(retirement);
		try { await retirement; }
		finally { retiringStages.delete(retirement); }
		return true;
	}

	async function cancelAllProjectBinReplacements(): Promise<void> {
		const pendingPreparation = preparation;
		preparationGeneration += 1;
		dependencies.lifetime.cancelTask(PROJECT_BIN_REPLACEMENT_TASK);
		for (const token of [...stages.keys()]) await cancelProjectBinReplacement(token);
		await Promise.all([pendingPreparation, ...retiringStages]);
	}

	async function discardImportedReplacement(
		sources: readonly ProjectBinSource[],
		releaseClaims?: () => void,
	): Promise<void> {
		try {
			for (const source of sources) {
				if (source.kind === 'video') {
					try {
						await dependencies.revokeVideoVisual(source.id);
					} catch {
						// Continue retiring the remaining runtime and persisted staging state.
					}
				}
			}
			for (const source of sources) {
				try {
					await dependencies.retireSourceChunkProvider(source.id);
				} catch {
					// Continue deleting the unreferenced replacement after runtime teardown failed.
				}
			}
			for (const source of sources) {
				dependencies.sourceBuffers.delete(source.id);
				dependencies.sourcePeaks.delete(source.id);
				dependencies.missingSourceIds.delete(source.id);
			}
			for (const source of sources) {
				if (source.kind === 'video') {
					try {
						await dependencies.store.deleteMediaAsset?.(source.id);
					} catch {
						// Replacement staging is best-effort cleanup of an unreferenced asset.
					}
				} else {
					try {
						await dependencies.store.deleteSource(source.id);
					} catch {
						// Replacement staging is best-effort cleanup of an unreferenced source.
					}
				}
			}
		} finally { releaseClaims?.(); }
	}
}

function requireImportedKind(
	clips: ReadonlyMap<ProjectBinMediaKind, ProjectBinClip>,
	kind: ProjectBinMediaKind,
): ProjectBinClip {
	const clip = clips.get(kind);
	if (!clip) throw new Error(`The imported Project Bin item is missing its ${kind} clip.`);
	return clip;
}

function sameKinds(first: readonly string[], second: readonly string[]): boolean {
	return first.length === second.length && first.every((kind, index) => kind === second[index]);
}

function sameDocument(first: ProjectBinDocumentSnapshot, second: ProjectBinDocumentSnapshot): boolean {
	return first.project === second.project && first.history === second.history;
}

function toCommandObject(clip: ProjectBinClip): CommandObject {
	return { ...clip };
}
