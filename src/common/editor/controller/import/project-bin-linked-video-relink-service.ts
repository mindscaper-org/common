/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortableRead } from '../../../foundation/abort-race.ts';
import {
	EDITOR_PROJECT_TASK_SCOPE,
	isCurrentAssertion,
	type EditorControllerLifetime,
	type EditorProjectToken,
	type EditorTaskScope,
} from '../shared/lifecycle.ts';
import { changedContentRelinkClassification } from './internal/linked-media/changed-content-relink-attribution.ts';
import { PROJECT_BIN_LINKED_ORIGINAL_RELINK_TASK } from './internal/project-bin/project-bin-linked-original-relink-task.ts';
import { compoundVideoItem, projectOwnsVideoSource, requireMatchingVideoItem, sameVideoSource, type ProjectBinLinkedVideoRelinkProject, type VideoSource } from './internal/project-bin/project-bin-linked-video-source.ts';
import { isObjectValue } from '../../../foundation/object-value.ts';
export const PROJECT_BIN_LINKED_VIDEO_RELINK_TASK = PROJECT_BIN_LINKED_ORIGINAL_RELINK_TASK;
const CLASSIFY_VIDEO_RELINK_TASK = 'project-bin-classify-linked-video';
const RECOVER_VIDEO_RELINK_TASK = 'project-bin-recover-linked-video';
type MaybePromise<Value> = PromiseLike<Value> | Value;

export interface ProjectBinLinkedVideoRelinkLocator {
	readonly locatorId: string;
	readonly locatorRevision: string;
}

export interface ProjectBinLinkedVideoRelinkBinding extends ProjectBinLinkedVideoRelinkLocator {
	readonly bindingToken: string;
	readonly byteLength: number;
	readonly sha256: string;
}

interface RelinkOptions {
	readonly admission?: 'exact-content' | 'changed-content';
	readonly expectedBindingToken: string;
	readonly expectedLocatorRevision: string;
	readonly expectedSnapshot: Blob;
	assertCanPublish(): void;
	readonly signal: AbortSignal;
}

export interface ProjectBinLinkedVideoRelinkDependencies {
	readonly lifetime: Pick<EditorControllerLifetime, 'assertActive' | 'startTask' | 'cancelTask'>;
	readonly missingSourceIds: Readonly<{
		has(sourceId: string): boolean;
		add(sourceId: string): unknown;
		delete(sourceId: string): boolean;
	}>;
	editingBlocked(): boolean;
	getProject(): ProjectBinLinkedVideoRelinkProject;
	captureProject(): EditorProjectToken;
	assertProject(token: EditorProjectToken): void;
	getLinkedVideoOriginalBinding(
		projectId: string,
		sourceId: string,
	): MaybePromise<ProjectBinLinkedVideoRelinkBinding | null>;
	stopTimelinePlayback(): MaybePromise<unknown>;
	stopProjectBinPreview(): MaybePromise<unknown>;
	revokeVideoVisual(sourceId: string): MaybePromise<unknown>;
	relinkLinkedVideoOriginal(
		projectId: string,
		source: VideoSource,
		locatorId: string,
		options: Readonly<RelinkOptions>,
	): MaybePromise<ProjectBinLinkedVideoRelinkBinding>;
	releaseLinkedVideoOriginalLocator(
		reference: ProjectBinLinkedVideoRelinkLocator,
	): MaybePromise<boolean>;
	activateVideoSource(
		source: VideoSource,
		options: Readonly<{ signal: AbortSignal }>,
	): MaybePromise<unknown>;
	digestContent(blob: Blob, options: Readonly<{ signal?: AbortSignal }>): MaybePromise<string>;
	admitChangedContentCandidate(
		file: Blob,
		source: VideoSource,
		options: Readonly<{ signal: AbortSignal }>,
	): MaybePromise<unknown>;
	deleteVideoDerivatives(sourceId: string): MaybePromise<unknown>;
	publish(): void;
}

export type ProjectBinLinkedVideoRelinkClassification = 'exact-content' | 'changed-content';

export interface ProjectBinLinkedVideoRelinkOptions {
	readonly allowChangedContent?: boolean;
	/** Product-owned synchronous mutation coupled to the changed-content binding CAS. */
	readonly changedContentProxyInvalidation?: Readonly<{
		commit(): void;
		confirmBindingPublished(): void;
	}>;
}

export interface ProjectBinLinkedVideoRelinkService {
	canRelinkLinkedVideo(clipId: string): Promise<boolean>;
	classifyLinkedVideoRelink(
		clipId: string,
		file: Blob,
	): Promise<ProjectBinLinkedVideoRelinkClassification>;
	relinkLinkedVideo(
		clipId: string,
		file: Blob,
		locator: ProjectBinLinkedVideoRelinkLocator,
		options?: Readonly<ProjectBinLinkedVideoRelinkOptions>,
	): Promise<string>;
	dispose(): Promise<void>;
}

/**
 * Rebind one Project Bin linked video. A product may couple one synchronous
 * changed-content invalidation to the binding publication boundary.
 */
export function createProjectBinLinkedVideoRelinkService(
	dependencies: ProjectBinLinkedVideoRelinkDependencies,
): Readonly<ProjectBinLinkedVideoRelinkService> {
	const settlements = new Set<Promise<void>>();
	const cleanupFailures: unknown[] = [];
	let operationSequence = 0;
	let disposed = false;
	let disposal: Promise<void> | null = null;
	return Object.freeze({ canRelinkLinkedVideo, classifyLinkedVideoRelink, relinkLinkedVideo, dispose });

	async function classifyLinkedVideoRelink(
		clipId: string,
		file: Blob,
	): Promise<ProjectBinLinkedVideoRelinkClassification> {
		assertNotDisposed(disposed);
		const task = dependencies.lifetime.startTask(CLASSIFY_VIDEO_RELINK_TASK, { scope: EDITOR_PROJECT_TASK_SCOPE });
		const { signal } = task;
		try {
			const project = dependencies.getProject();
			const projectToken = dependencies.captureProject();
			const { source } = compoundVideoItem(project, clipId, true);
			let itemProject = project;
			const assertItemCurrent = () => {
				assertCurrent(dependencies, task, projectToken);
				const current = dependencies.getProject();
				if (current === itemProject) return;
				requireMatchingVideoItem(current, project.id, clipId, source);
				itemProject = current;
			};
			const binding = await raceAbortableRead(() => dependencies.getLinkedVideoOriginalBinding(project.id, source.id), signal);
			assertItemCurrent();
			if (!binding) throw new Error('The Project Bin video is not currently bound to a linked original.');
			if (file.size !== binding.byteLength) return changedContentRelinkClassification(source);
			const digest = await raceAbortableRead(() => dependencies.digestContent(file, { signal }), signal);
			assertItemCurrent();
			return digest === binding.sha256 ? 'exact-content' : changedContentRelinkClassification(source);
		} finally { task.finish(); }
	}

	async function canRelinkLinkedVideo(clipId: string): Promise<boolean> {
		assertNotDisposed(disposed);
		dependencies.lifetime.assertActive();
		const project = dependencies.getProject();
		const projectToken = dependencies.captureProject();
		const source = compoundVideoItem(project, clipId, false)?.source;
		if (!source) return false;
		const binding = await dependencies.getLinkedVideoOriginalBinding(project.id, source.id);
		assertNotDisposed(disposed);
		dependencies.lifetime.assertActive();
		dependencies.assertProject(projectToken);
		if (!binding) return false;
		const current = dependencies.getProject();
		return current === project
			|| (current.id === project.id && sameVideoSource(compoundVideoItem(current, clipId, false)?.source, source));
	}

	function relinkLinkedVideo(
		clipId: string,
		file: Blob,
		locator: ProjectBinLinkedVideoRelinkLocator,
		relinkOptions: Readonly<ProjectBinLinkedVideoRelinkOptions> = {},
	): Promise<string> {
		const operation = performRelink(clipId, file, locator, relinkOptions);
		const settlement: Promise<void> = operation.then(() => undefined, () => undefined).finally(() => {
			settlements.delete(settlement);
		});
		settlements.add(settlement);
		return operation;
	}

	async function performRelink(
		clipId: string,
		file: Blob,
		locator: ProjectBinLinkedVideoRelinkLocator,
		relinkOptions: Readonly<ProjectBinLinkedVideoRelinkOptions>,
	): Promise<string> {
		const candidate = locatorSnapshot(locator);
		let operationId = 0;
		let task: EditorTaskScope | null = null;
		let projectToken: EditorProjectToken | null = null;
		let source: VideoSource | null = null;
		let oldBinding: ProjectBinLinkedVideoRelinkBinding | null = null;
		let wasMissing = false;
		let revocationStarted = false;
		let published = false;
		let activationStarted = false;
		let activated = false;
		let invalidationCommitted = false;
		try {
			assertNotDisposed(disposed);
			assertChangedContentInvalidation(relinkOptions.changedContentProxyInvalidation);
			task = dependencies.lifetime.startTask(PROJECT_BIN_LINKED_VIDEO_RELINK_TASK, {
				scope: EDITOR_PROJECT_TASK_SCOPE,
			});
			const activeTask = task;
			const project = dependencies.getProject();
			const activeToken = dependencies.captureProject();
			projectToken = activeToken;
			assertWritable(dependencies);
			let item = compoundVideoItem(project, clipId, true);
			const selectedSource = item.source;
			source = selectedSource;
			let itemProject = project;
			let silentItemRequired = false;
			const assertItemCurrent = () => {
				assertCurrent(dependencies, activeTask, activeToken);
				const current = dependencies.getProject();
				if (current === itemProject) return;
				const currentItem = requireMatchingVideoItem(current, project.id, clipId, selectedSource);
				if (silentItemRequired) assertSilentVideoItem(currentItem.hasAudioMember);
				item = currentItem;
				itemProject = current;
			};
			oldBinding = await raceAbortableRead(() => dependencies.getLinkedVideoOriginalBinding(project.id, selectedSource.id), activeTask.signal);
			assertItemCurrent();
			assertWritable(dependencies);
			if (!oldBinding) {
				throw new Error('The Project Bin video is not currently bound to a linked original.');
			}
			const changedContent = file.size !== oldBinding.byteLength
				|| await raceAbortableRead(() => dependencies.digestContent(file, { signal: activeTask.signal }), activeTask.signal) !== oldBinding.sha256;
			assertItemCurrent();
			assertWritable(dependencies);
			if (changedContent) {
				changedContentRelinkClassification(source);
				if (relinkOptions.allowChangedContent !== true) {
					throw new Error(
						'The selected linked video original has changed content; '
						+ 'changed-content relink requires explicit confirmation.',
					);
				}
				if (source.hasAudio !== false) {
					throw new Error(
						'The linked video source retains canonical extracted audio; '
						+ 'changed-content relink requires a silent video source.',
					);
				}
				assertSilentVideoItem(item.hasAudioMember);
				silentItemRequired = true;
				const { signal } = activeTask;
				await raceAbortableRead(() => dependencies.admitChangedContentCandidate(file, selectedSource, { signal }), signal);
				assertItemCurrent();
				assertWritable(dependencies);
			}
			wasMissing = dependencies.missingSourceIds.has(source.id);

			await dependencies.stopTimelinePlayback();
			assertItemCurrent();
			await dependencies.stopProjectBinPreview();
			assertItemCurrent();
			assertWritable(dependencies);
			operationId = ++operationSequence;
			dependencies.lifetime.cancelTask(RECOVER_VIDEO_RELINK_TASK);
			revocationStarted = true;
			await dependencies.revokeVideoVisual(source.id);
			assertItemCurrent();
			assertWritable(dependencies);
			assertAvailabilityStable(dependencies, source.id, wasMissing);

			const rebound = await dependencies.relinkLinkedVideoOriginal(
				project.id,
				source,
				candidate.locatorId,
				Object.freeze({
					...(!!changedContent && { admission: 'changed-content' as const }),
					expectedBindingToken: oldBinding.bindingToken,
					expectedLocatorRevision: candidate.locatorRevision,
					expectedSnapshot: file,
					assertCanPublish: () => {
						assertItemCurrent();
						assertWritable(dependencies);
						assertAvailabilityStable(dependencies, selectedSource.id, wasMissing);
						if (changedContent && relinkOptions.changedContentProxyInvalidation
							&& !invalidationCommitted) {
							const result = relinkOptions.changedContentProxyInvalidation.commit();
							if (isPromiseLike(result)) {
								throw new TypeError('Changed-content project invalidation must be synchronous.');
							}
							invalidationCommitted = true;
							assertItemCurrent();
							assertWritable(dependencies);
						}
					},
					signal: activeTask.signal,
				}),
			);
			published = true;
			if (changedContent && relinkOptions.changedContentProxyInvalidation) {
				if (!invalidationCommitted) {
					throw new Error('Changed-content binding published without its project invalidation fence.');
				}
				const result = relinkOptions.changedContentProxyInvalidation.confirmBindingPublished();
				if (isPromiseLike(result)) {
					throw new TypeError('Changed-content binding confirmation must be synchronous.');
				}
			}
			const publishedCandidate = sameLocator(rebound, candidate);
			if (changedContent && publishedCandidate && operationOwnsSource(projectToken, operationId, source)) {
				try { await dependencies.deleteVideoDerivatives(source.id); }
				catch (purgeError) { cleanupFailures.push(purgeError); }
			}
			assertCurrent(dependencies, activeTask, projectToken, source);
			if (!publishedCandidate) {
				throw new Error('The linked-video relink published an unexpected locator snapshot.');
			}

			activationStarted = true;
			const visual = await dependencies.activateVideoSource(source, { signal: activeTask.signal });
			if (visual === null) throw new Error('The relinked Project Bin video could not be activated.');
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
					revocationStarted && !wasMissing,
				);
			}
			if (!activated && source && projectToken && operationOwnsSource(projectToken, operationId, source)) {
				const failures: unknown[] = [];
				if (activationStarted) {
					try { await dependencies.revokeVideoVisual(source.id); }
					catch (cleanupError) { failures.push(cleanupError); }
				}
				if (operationOwnsSource(projectToken, operationId, source)
					&& !dependencies.missingSourceIds.has(source.id)) {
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
						'Linked-video relink activation cleanup failed.',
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
		candidate: ProjectBinLinkedVideoRelinkLocator,
		oldBinding: ProjectBinLinkedVideoRelinkBinding | null,
		source: VideoSource | null,
		projectToken: EditorProjectToken | null,
		operationId: number,
		restoreVisual: boolean,
	): Promise<unknown> {
		const failures: unknown[] = [];
		if (restoreVisual && source && projectToken
			&& operationOwnsSource(projectToken, operationId, source)) {
			let recovery: EditorTaskScope | null = null;
			let recoveryStarted = false;
			try {
				recovery = dependencies.lifetime.startTask(RECOVER_VIDEO_RELINK_TASK, { scope: EDITOR_PROJECT_TASK_SCOPE });
				recoveryStarted = true;
				const visual = await dependencies.activateVideoSource(source, { signal: recovery.signal });
				if (visual === null) {
					throw new Error('The previous Project Bin video could not be restored.');
				}
				if (operationOwnsSource(projectToken, operationId, source)
					&& dependencies.missingSourceIds.has(source.id)) {
					dependencies.missingSourceIds.delete(source.id);
					dependencies.publish();
				}
			} catch (recoveryError) {
				if (!recovery?.signal.aborted || recoveryError !== recovery.signal.reason) failures.push(recoveryError);
				if (recoveryStarted && operationOwnsSource(projectToken, operationId, source)) {
					try { await dependencies.revokeVideoVisual(source.id); }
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
			} finally { recovery?.finish(); }
		}
		if (!sameLocator(oldBinding, candidate)) {
			try {
				if (!await dependencies.releaseLinkedVideoOriginalLocator(candidate)) {
					throw new Error('The unused linked-video relink locator was not released.');
				}
			} catch (cleanupError) {
				failures.push(cleanupError);
			}
		}
		if (!failures.length) return primary;
		const failure = new AggregateError(
			[primary, ...failures],
			'Linked-video relink and prepublication cleanup both failed.',
			{ cause: primary },
		);
		cleanupFailures.push(failure);
		return failure;
	}

	function operationOwnsSource(projectToken: EditorProjectToken, operationId: number, source: VideoSource): boolean {
		if (disposed || operationId !== operationSequence) return false;
		if (!isCurrentAssertion(() => {
			dependencies.lifetime.assertActive();
			dependencies.assertProject(projectToken);
		})) return false;
		const project = dependencies.getProject();
		return project.id === projectToken.projectId && projectOwnsVideoSource(project, source);
	}

	function dispose(): Promise<void> {
		if (disposal) return disposal;
		disposed = true;
		dependencies.lifetime.cancelTask(CLASSIFY_VIDEO_RELINK_TASK);
		dependencies.lifetime.cancelTask(RECOVER_VIDEO_RELINK_TASK);
		dependencies.lifetime.cancelTask(PROJECT_BIN_LINKED_VIDEO_RELINK_TASK);
		disposal = Promise.all([...settlements]).then(() => {
			if (cleanupFailures.length) {
				throw new AggregateError(
					[...cleanupFailures],
					'Linked-video relink candidate cleanup failed during disposal.',
				);
			}
		});
		return disposal;
	}
}

function assertNotDisposed(disposed: boolean): void {
	if (disposed) throw new DOMException('The linked-video relink service is disposed.', 'AbortError');
}

function assertSilentVideoItem(hasAudioMember: boolean): void {
	if (hasAudioMember) {
		throw new Error('The Project Bin item pairs the video with an audio member; changed-content relink requires a silent video item.');
	}
}

function assertChangedContentInvalidation(
	value: ProjectBinLinkedVideoRelinkOptions['changedContentProxyInvalidation'],
): void {
	if (value !== undefined
		&& (!isObjectValue(value)
			|| typeof value.commit !== 'function'
			|| typeof value.confirmBindingPublished !== 'function')) {
		throw new TypeError('Changed-content project invalidation requires its exact synchronous callbacks.');
	}
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return Boolean(value && (typeof value === 'object' || typeof value === 'function')
		&& typeof (value as Readonly<{ then?: unknown }>).then === 'function');
}

function assertCurrent(
	dependencies: Pick<ProjectBinLinkedVideoRelinkDependencies, 'assertProject' | 'getProject'>,
	task: EditorTaskScope,
	projectToken: EditorProjectToken,
	source?: VideoSource,
): void {
	task.assertCurrent();
	dependencies.assertProject(projectToken);
	if (source) {
		const project = dependencies.getProject();
		if (project.id !== projectToken.projectId || !projectOwnsVideoSource(project, source)) {
			throw new DOMException('The linked-video relink source changed.', 'AbortError');
		}
	}
}

function assertWritable(
	dependencies: Pick<ProjectBinLinkedVideoRelinkDependencies, 'editingBlocked'>,
): void {
	if (dependencies.editingBlocked()) throw new Error('Project editing is blocked.');
}

function assertAvailabilityStable(
	dependencies: Pick<ProjectBinLinkedVideoRelinkDependencies, 'missingSourceIds'>,
	sourceId: string,
	wasMissing: boolean,
): void {
	if (wasMissing && !dependencies.missingSourceIds.has(sourceId)) {
		throw new Error('The linked Project Bin video became available before relink publication.');
	}
}

function locatorSnapshot(locator: ProjectBinLinkedVideoRelinkLocator): ProjectBinLinkedVideoRelinkLocator {
	if (!locator || typeof locator !== 'object'
		|| typeof locator.locatorId !== 'string' || !locator.locatorId
		|| typeof locator.locatorRevision !== 'string' || !locator.locatorRevision) {
		throw new TypeError('An exact linked-video locator snapshot is required.');
	}
	return Object.freeze({
		locatorId: locator.locatorId,
		locatorRevision: locator.locatorRevision,
	});
}

function sameLocator(
	left: ProjectBinLinkedVideoRelinkLocator | null,
	right: ProjectBinLinkedVideoRelinkLocator,
): boolean {
	return left?.locatorId === right.locatorId
		&& left.locatorRevision === right.locatorRevision;
}
