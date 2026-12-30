/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortableRead } from '../../../../../foundation/abort-race.ts';
import {
	EDITOR_PROJECT_TASK_SCOPE,
	isCurrentAssertion,
	type EditorControllerLifetime,
	type EditorProjectToken,
	type EditorTaskScope,
} from '../../../shared/lifecycle.ts';
import { changedContentRelinkClassification } from '../linked-media/changed-content-relink-attribution.ts';
import { PROJECT_BIN_LINKED_ORIGINAL_RELINK_TASK } from './project-bin-linked-original-relink-task.ts';
import { compoundAudioSource, projectOwnsAudioSource, sameAudioSource, type AudioSource, type ProjectBinLinkedAudioRelinkProject } from './project-bin-linked-audio-source.ts';
import { isObjectValue } from '../../../../../foundation/object-value.ts';
export const PROJECT_BIN_LINKED_AUDIO_RELINK_TASK = PROJECT_BIN_LINKED_ORIGINAL_RELINK_TASK;
const CLASSIFY_AUDIO_RELINK_TASK = 'project-bin-classify-linked-audio';
type MaybePromise<Value> = PromiseLike<Value> | Value;

export interface ProjectBinLinkedAudioRelinkLocator {
	readonly locatorId: string;
	readonly locatorRevision: string;
}

export interface ProjectBinLinkedAudioRelinkBinding extends ProjectBinLinkedAudioRelinkLocator {
	readonly kind: 'audio';
	readonly bindingToken: string;
	readonly byteLength: number;
	readonly sha256: string;
}

interface LinkedOriginalBinding extends ProjectBinLinkedAudioRelinkLocator {
	readonly kind: string;
	readonly bindingToken: string;
	readonly byteLength?: number;
	readonly sha256?: string;
}

interface RelinkOptions {
	readonly admission?: 'exact-content' | 'changed-content';
	readonly expectedBindingToken: string;
	readonly expectedLocatorRevision: string;
	readonly expectedSnapshot: Blob;
	assertCanPublish(): void;
	readonly signal: AbortSignal;
}

interface LinkedAudioLocatorReference extends ProjectBinLinkedAudioRelinkLocator {
	readonly kind: 'audio';
}

export interface ProjectBinLinkedAudioRelinkDependencies {
	readonly lifetime: Pick<EditorControllerLifetime, 'assertActive' | 'startTask' | 'cancelTask'>;
	readonly missingSourceIds: Readonly<{
		has(sourceId: string): boolean;
		add(sourceId: string): unknown;
		delete(sourceId: string): boolean;
	}>;
	editingBlocked(): boolean;
	getProject(): ProjectBinLinkedAudioRelinkProject;
	captureProject(): EditorProjectToken;
	assertProject(token: EditorProjectToken): void;
	getLinkedOriginalBinding(
		projectId: string,
		sourceId: string,
	): MaybePromise<LinkedOriginalBinding | null>;
	digestContent(blob: Blob, options: Readonly<{ signal?: AbortSignal }>): MaybePromise<string>;
	admitChangedContentCandidate(
		file: Blob,
		source: AudioSource,
		options: Readonly<{ signal: AbortSignal }>,
	): MaybePromise<unknown>;
	stopTimelinePlayback(): MaybePromise<unknown>;
	stopProjectBinPreview(options: Readonly<{ dispose: true }>): MaybePromise<unknown>;
	retireSourceChunkProvider(sourceId: string): MaybePromise<void>;
	relinkLinkedAudioOriginal(
		projectId: string,
		source: AudioSource,
		locatorId: string,
		options: Readonly<RelinkOptions>,
	): MaybePromise<ProjectBinLinkedAudioRelinkBinding>;
	releaseLinkedOriginalLocator(reference: LinkedAudioLocatorReference): MaybePromise<boolean>;
	invalidateSourceRuntime(sourceId: string): MaybePromise<void>;
	getSourceMetadata(storageKey: string): MaybePromise<unknown>;
	activateStoredSource(source: AudioSource, metadata: unknown, options?: Readonly<{ signal: AbortSignal }>): MaybePromise<unknown>;
	publish(): void;
}

export interface ProjectBinLinkedAudioRelinkService {
	canRelinkLinkedAudio(clipId: string): Promise<boolean>;
	classifyLinkedAudioRelink(
		clipId: string,
		file: Blob,
		target: ProjectBinLinkedAudioRelinkTarget,
	): Promise<ProjectBinLinkedAudioRelinkClassification>;
	relinkLinkedAudio(
		clipId: string,
		file: Blob,
		locator: ProjectBinLinkedAudioRelinkLocator,
		target: ProjectBinLinkedAudioRelinkTarget,
		options?: Readonly<{ allowChangedContent?: boolean }>,
	): Promise<string>;
	dispose(): Promise<void>;
}

export type ProjectBinLinkedAudioRelinkClassification = 'exact-content' | 'changed-content';

export interface ProjectBinLinkedAudioRelinkTarget {
	readonly projectId: string;
	readonly projectRevision: number;
}

/**
 * Rebind one Project Bin linked-PCM source without changing the project document.
 * Storage publication is the ownership boundary for the selected locator.
 */
export function createProjectBinLinkedAudioRelinkService(
	dependencies: ProjectBinLinkedAudioRelinkDependencies,
): Readonly<ProjectBinLinkedAudioRelinkService> {
	const settlements = new Set<Promise<void>>();
	const cleanupFailures: unknown[] = [];
	let operationSequence = 0;
	let disposed = false;
	let disposal: Promise<void> | null = null;

	return Object.freeze({
		canRelinkLinkedAudio,
		classifyLinkedAudioRelink,
		relinkLinkedAudio,
		dispose,
	});

	async function classifyLinkedAudioRelink(
		clipId: string,
		file: Blob,
		target: ProjectBinLinkedAudioRelinkTarget,
	): Promise<ProjectBinLinkedAudioRelinkClassification> {
		const expectedTarget = projectTargetSnapshot(target);
		assertNotDisposed(disposed);
		const task = dependencies.lifetime.startTask(CLASSIFY_AUDIO_RELINK_TASK, { scope: EDITOR_PROJECT_TASK_SCOPE });
		const { signal } = task;
		try {
			const project = dependencies.getProject();
			assertProjectTarget(project, expectedTarget);
			const projectToken = dependencies.captureProject();
			const source = compoundAudioSource(project, clipId, true);
			const binding = await raceAbortableRead(() => dependencies.getLinkedOriginalBinding(project.id, source.id), signal);
			assertCurrent(dependencies, task, projectToken);
			assertProjectTarget(dependencies.getProject(), expectedTarget);
			if (binding?.kind !== 'audio') {
				throw new Error('The Project Bin audio source is not currently bound to a linked audio original.');
			}
			const currentBinding = requiredAudioRelinkBinding(binding);
			if (file.size !== currentBinding.byteLength) return changedContentRelinkClassification(source);
			const digest = await raceAbortableRead(() => dependencies.digestContent(file, { signal }), signal);
			assertCurrent(dependencies, task, projectToken);
			assertProjectTarget(dependencies.getProject(), expectedTarget);
			return digest === currentBinding.sha256 ? 'exact-content' : changedContentRelinkClassification(source);
		} finally { task.finish(); }
	}

	async function canRelinkLinkedAudio(clipId: string): Promise<boolean> {
		assertNotDisposed(disposed);
		dependencies.lifetime.assertActive();
		const project = dependencies.getProject();
		const projectToken = dependencies.captureProject();
		const source = compoundAudioSource(project, clipId, false);
		if (!source) return false;
		const binding = await dependencies.getLinkedOriginalBinding(project.id, source.id);
		assertNotDisposed(disposed);
		dependencies.lifetime.assertActive();
		dependencies.assertProject(projectToken);
		if (binding?.kind !== 'audio') return false;
		const current = dependencies.getProject();
		return current === project
			|| (current.id === project.id && sameAudioSource(compoundAudioSource(current, clipId, false), source));
	}

	function relinkLinkedAudio(
		clipId: string,
		file: Blob,
		locator: ProjectBinLinkedAudioRelinkLocator,
		target: ProjectBinLinkedAudioRelinkTarget,
		relinkOptions: Readonly<{ allowChangedContent?: boolean }> = {},
	): Promise<string> {
		const operation = performRelink(clipId, file, locator, target, relinkOptions);
		const settlement: Promise<void> = operation.then(() => undefined, () => undefined).finally(() => {
			settlements.delete(settlement);
		});
		settlements.add(settlement);
		return operation;
	}

	async function performRelink(
		clipId: string,
		file: Blob,
		locator: ProjectBinLinkedAudioRelinkLocator,
		target: ProjectBinLinkedAudioRelinkTarget,
		relinkOptions: Readonly<{ allowChangedContent?: boolean }>,
	): Promise<string> {
		const candidate = locatorSnapshot(locator);
		let operationId = 0;
		let task: EditorTaskScope | null = null;
		let projectToken: EditorProjectToken | null = null;
		let source: AudioSource | null = null;
		let oldBinding: ProjectBinLinkedAudioRelinkBinding | null = null;
		let retirementStarted = false;
		let published = false;
		let invalidationStarted = false;
		let activationStarted = false;
		let activated = false;
		try {
			const expectedTarget = projectTargetSnapshot(target);
			if (disposed) throw new DOMException('The linked-audio relink service is disposed.', 'AbortError');
			const project = dependencies.getProject();
			assertProjectTarget(project, expectedTarget);
			task = dependencies.lifetime.startTask(PROJECT_BIN_LINKED_AUDIO_RELINK_TASK, {
				scope: EDITOR_PROJECT_TASK_SCOPE,
			});
			const activeTask = task;
			projectToken = dependencies.captureProject();
			assertWritable(dependencies);
			const selectedSource = compoundAudioSource(project, clipId, true);
			source = selectedSource;
			const { signal } = activeTask;
			const binding = await raceAbortableRead(() => dependencies.getLinkedOriginalBinding(project.id, selectedSource.id), signal);
			assertCurrent(dependencies, activeTask, projectToken);
			assertProjectTarget(dependencies.getProject(), expectedTarget);
			assertWritable(dependencies);
			if (binding?.kind !== 'audio') {
				throw new Error('The Project Bin audio source is not currently bound to a linked audio original.');
			}
			oldBinding = requiredAudioRelinkBinding(binding);
			const changedContent = file.size !== oldBinding.byteLength
				|| await raceAbortableRead(() => dependencies.digestContent(file, { signal }), signal) !== oldBinding.sha256;
			assertCurrent(dependencies, activeTask, projectToken);
			assertProjectTarget(dependencies.getProject(), expectedTarget);
			assertWritable(dependencies);
			if (changedContent) {
				changedContentRelinkClassification(source);
				if (relinkOptions.allowChangedContent !== true) {
					throw new Error(
						'The selected linked audio original has changed content; '
						+ 'changed-content relink requires explicit confirmation.',
					);
				}
				await raceAbortableRead(() => dependencies.admitChangedContentCandidate(file, selectedSource, { signal }), signal);
				assertCurrent(dependencies, activeTask, projectToken);
				assertProjectTarget(dependencies.getProject(), expectedTarget);
				assertWritable(dependencies);
			}

			await dependencies.stopTimelinePlayback();
			assertCurrent(dependencies, activeTask, projectToken);
			assertProjectTarget(dependencies.getProject(), expectedTarget);
			await dependencies.stopProjectBinPreview({ dispose: true });
			assertCurrent(dependencies, activeTask, projectToken);
			assertProjectTarget(dependencies.getProject(), expectedTarget);
			assertWritable(dependencies);
			operationId = ++operationSequence;
			retirementStarted = true;
			await dependencies.retireSourceChunkProvider(source.id);
			assertCurrent(dependencies, activeTask, projectToken);
			assertProjectTarget(dependencies.getProject(), expectedTarget);
			assertWritable(dependencies);

			const rebound = await dependencies.relinkLinkedAudioOriginal(
				project.id,
				source,
				candidate.locatorId,
				Object.freeze({
					...(!!changedContent && { admission: 'changed-content' as const }),
					expectedBindingToken: oldBinding.bindingToken,
					expectedLocatorRevision: candidate.locatorRevision,
					expectedSnapshot: file,
					assertCanPublish: () => {
						assertCurrent(dependencies, activeTask, projectToken as EditorProjectToken);
						assertProjectTarget(dependencies.getProject(), expectedTarget);
						assertWritable(dependencies);
					},
					signal: activeTask.signal,
				}),
			);
			published = true;
			assertCurrent(dependencies, activeTask, projectToken, source);
			if (rebound.kind !== 'audio' || !sameLocator(rebound, candidate)) {
				throw new Error('The linked-audio relink published an unexpected locator snapshot.');
			}

			invalidationStarted = true;
			await dependencies.invalidateSourceRuntime(source.id);
			assertCurrent(dependencies, activeTask, projectToken, source);
			const storageKey = source.storageKey || source.id;
			const rawMetadata = await raceAbortableRead(() => dependencies.getSourceMetadata(storageKey), activeTask.signal);
			assertCurrent(dependencies, activeTask, projectToken, source);
			const metadata = requiredSourceMetadata(rawMetadata);
			activationStarted = true;
			const activation = await dependencies.activateStoredSource(source, metadata, { signal: activeTask.signal });
			if (activation == null) {
				throw new Error('The relinked Project Bin audio source could not be activated.');
			}
			activated = true;
			assertCurrent(dependencies, activeTask, projectToken, source);
			dependencies.missingSourceIds.delete(source.id);
			dependencies.publish();
			return source.id;
		} catch (error) {
			if (!published) {
				throw await handlePrepublicationFailure(
					error,
					candidate,
					oldBinding,
					source,
					projectToken,
					operationId,
					retirementStarted,
				);
			}
			if (activated && source && projectToken && operationOwnsSource(projectToken, operationId, source)) {
				try {
					dependencies.missingSourceIds.delete(source.id);
					dependencies.publish();
				} catch (stateError) {
					const failure = new AggregateError(
						[error, stateError],
						'Linked-audio relink availability publication failed.',
						{ cause: error },
					);
					cleanupFailures.push(failure);
					throw failure;
				}
			}
			if (!activated && source && projectToken) {
				const failures: unknown[] = [];
				if (activationStarted && operationOwnsSource(projectToken, operationId, source)) {
					try { await dependencies.retireSourceChunkProvider(source.id); }
					catch (cleanupError) { failures.push(cleanupError); }
				}
				if ((!invalidationStarted || activationStarted) && operationOwnsSource(projectToken, operationId, source)) {
					try { await dependencies.invalidateSourceRuntime(source.id); }
					catch (cleanupError) { failures.push(cleanupError); }
				}
				if (operationOwnsSource(projectToken, operationId, source)) {
					try {
						dependencies.missingSourceIds.add(source.id);
						dependencies.publish();
					} catch (stateError) {
						failures.push(stateError);
					}
				}
				if (failures.length) {
					const failure = new AggregateError(
						[error, ...failures],
						'Linked-audio relink activation cleanup failed.',
						{ cause: error },
					);
					cleanupFailures.push(failure);
					throw failure;
				}
			}
			throw error;
		} finally {
			task?.finish();
		}
	}

	async function handlePrepublicationFailure(
		primary: unknown,
		candidate: ProjectBinLinkedAudioRelinkLocator,
		oldBinding: ProjectBinLinkedAudioRelinkBinding | null,
		source: AudioSource | null,
		projectToken: EditorProjectToken | null,
		operationId: number,
		retirementStarted: boolean,
	): Promise<unknown> {
		const failures: unknown[] = [];
		if (retirementStarted && source && projectToken
			&& operationOwnsSource(projectToken, operationId, source)) {
			let recoveryActivationStarted = false;
			try {
				const metadata = await dependencies.getSourceMetadata(source.storageKey || source.id);
				if (operationOwnsSource(projectToken, operationId, source)) {
					const storedMetadata = requiredSourceMetadata(metadata);
					recoveryActivationStarted = true;
					const activation = await dependencies.activateStoredSource(source, storedMetadata);
					if (activation == null) {
						throw new Error('The previous Project Bin audio source could not be restored.');
					}
					if (operationOwnsSource(projectToken, operationId, source)
						&& dependencies.missingSourceIds.has(source.id)) {
						dependencies.missingSourceIds.delete(source.id);
						dependencies.publish();
					}
				}
			} catch (recoveryError) {
				failures.push(recoveryError);
				if (recoveryActivationStarted && operationOwnsSource(projectToken, operationId, source)) {
					try { await dependencies.retireSourceChunkProvider(source.id); }
					catch (cleanupError) { failures.push(cleanupError); }
					if (operationOwnsSource(projectToken, operationId, source)) {
						try { await dependencies.invalidateSourceRuntime(source.id); }
						catch (cleanupError) { failures.push(cleanupError); }
					}
				}
				if (operationOwnsSource(projectToken, operationId, source)) {
					try {
						dependencies.missingSourceIds.add(source.id);
						dependencies.publish();
					} catch (stateError) {
						failures.push(stateError);
					}
				}
			}
		}
		if (!sameLocator(oldBinding, candidate)) {
			try {
				if (!await dependencies.releaseLinkedOriginalLocator({ kind: 'audio', ...candidate })) {
					throw new Error('The unused linked-audio relink locator was not released.');
				}
			} catch (cleanupError) {
				failures.push(cleanupError);
			}
		}
		if (!failures.length) return primary;
		const failure = new AggregateError(
			[primary, ...failures],
			'Linked-audio relink and prepublication cleanup both failed.',
			{ cause: primary },
		);
		cleanupFailures.push(failure);
		return failure;
	}

	function operationOwnsSource(projectToken: EditorProjectToken, operationId: number, source: AudioSource): boolean {
		if (disposed || operationId !== operationSequence) return false;
		if (!isCurrentAssertion(() => {
			dependencies.lifetime.assertActive();
			dependencies.assertProject(projectToken);
		})) return false;
		const project = dependencies.getProject();
		return project.id === projectToken.projectId && projectOwnsAudioSource(project, source);
	}

	function dispose(): Promise<void> {
		if (disposal) return disposal;
		disposed = true;
		dependencies.lifetime.cancelTask(CLASSIFY_AUDIO_RELINK_TASK);
		dependencies.lifetime.cancelTask(PROJECT_BIN_LINKED_AUDIO_RELINK_TASK);
		disposal = Promise.all([...settlements]).then(() => {
			if (cleanupFailures.length) {
				throw new AggregateError(
					[...cleanupFailures],
					'Linked-audio relink cleanup failed during disposal.',
				);
			}
		});
		return disposal;
	}
}

function assertNotDisposed(disposed: boolean): void {
	if (disposed) throw new DOMException('The linked-audio relink service is disposed.', 'AbortError');
}

function requiredSourceMetadata(value: unknown): object {
	if (!isObjectValue(value) || Array.isArray(value)) {
		throw new Error('The linked Project Bin audio source has no stored metadata.');
	}
	return value;
}

function requiredAudioRelinkBinding(
	binding: LinkedOriginalBinding,
): ProjectBinLinkedAudioRelinkBinding {
	if (binding.kind !== 'audio'
		|| !Number.isSafeInteger(binding.byteLength) || Number(binding.byteLength) < 1
		|| typeof binding.sha256 !== 'string' || !binding.sha256) {
		throw new Error('The linked Project Bin audio binding has invalid content identity.');
	}
	return binding as ProjectBinLinkedAudioRelinkBinding;
}

function assertCurrent(
	dependencies: Pick<ProjectBinLinkedAudioRelinkDependencies, 'assertProject' | 'getProject'>,
	task: EditorTaskScope,
	projectToken: EditorProjectToken,
	source?: AudioSource,
): void {
	task.assertCurrent();
	dependencies.assertProject(projectToken);
	if (source && !projectOwnsAudioSource(dependencies.getProject(), source)) {
		throw new DOMException('The linked-audio relink source changed.', 'AbortError');
	}
}

function assertWritable(
	dependencies: Pick<ProjectBinLinkedAudioRelinkDependencies, 'editingBlocked'>,
): void {
	if (dependencies.editingBlocked()) throw new Error('Project editing is blocked.');
}

function locatorSnapshot(locator: ProjectBinLinkedAudioRelinkLocator): ProjectBinLinkedAudioRelinkLocator {
	if (!locator || typeof locator !== 'object'
		|| typeof locator.locatorId !== 'string' || !locator.locatorId
		|| typeof locator.locatorRevision !== 'string' || !locator.locatorRevision) {
		throw new TypeError('An exact linked-audio locator snapshot is required.');
	}
	return Object.freeze({
		locatorId: locator.locatorId,
		locatorRevision: locator.locatorRevision,
	});
}

function projectTargetSnapshot(target: ProjectBinLinkedAudioRelinkTarget): ProjectBinLinkedAudioRelinkTarget {
	if (!target || typeof target !== 'object'
		|| typeof target.projectId !== 'string' || !target.projectId
		|| !Number.isSafeInteger(target.projectRevision) || target.projectRevision < 0) {
		throw new TypeError('An exact linked-audio project target is required.');
	}
	return Object.freeze({ projectId: target.projectId, projectRevision: target.projectRevision });
}

function assertProjectTarget(
	project: ProjectBinLinkedAudioRelinkProject,
	target: ProjectBinLinkedAudioRelinkTarget,
): void {
	if (project.id !== target.projectId || project.revision !== target.projectRevision) {
		throw new DOMException('The linked-audio relink project target changed.', 'AbortError');
	}
}

function sameLocator(
	left: ProjectBinLinkedAudioRelinkLocator | null,
	right: ProjectBinLinkedAudioRelinkLocator,
): boolean {
	return left?.locatorId === right.locatorId
		&& left.locatorRevision === right.locatorRevision;
}
