/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortablePromise } from '../../../foundation/abort-race.ts';
import { isAudioMediaKind, isOfflineInterchangeAudioSource } from '../../audio-media-kind.ts';
import { hasProjectBinMediaAuthority } from '../../project-schema-version.ts';
import { createProjectVisualFrequencyReaders } from './internal/project-visual-frequency-readers.ts';
import { createProjectVisualLookup, readProjectBinClips } from './internal/project-visual-lookup.ts';
import { createVisibleClipQuery } from './internal/project-visible-clips.ts';
import {
	createVideoVisualDocumentMembership, createVideoVisualMediaSynchronizer, sameVideoVisualPreviewMetadata,
	videoVisualMediaIdentity, videoVisualPreviewMetadataIdentity, type VideoVisualPreviewDemand,
} from './internal/video-visual-media-sync.ts';
import { createVideoVisualDerivativePublisher, retainVideoVisualDerivatives } from './internal/video-visual-derivatives.ts';
import { createVideoPicturePlaybackUrls } from './internal/video-picture-playback-urls.ts';
import {
	resolveRuntimeTimelineClips,
	type RuntimeClipProject,
} from '../../runtime-clip-projection.ts';
import { acquireVideoTimingIndex } from '../../video-source-time.ts';
export type * from './project-visual-types.ts';
import type {
	ClipVisualData,
	MissingTimelineSourceOptions,
	TimelineSourceInventory,
	LinkedVideoPlaybackLease,
	ProjectVisualClip,
	ProjectVisualProject,
	ProjectVisualService,
	ProjectVisualServiceDependencies,
	ProjectVisualSource,
	ProjectVisualTrack,
	VideoSourceVisualData,
	VideoVisual,
	VideoVisualActivationOptions,
	VideoVisualRecord,
	VideoVisualRetirementOptions,
} from './project-visual-types.ts';

interface VideoActivationRead {
	readonly urls: string[];
	readonly retirement: AbortController;
	lease: LinkedVideoPlaybackLease | null;
	cleanups?: Promise<void>[];
	result?: Promise<Readonly<VideoVisual> | null>;
}

export function createProjectVisualService(
	dependencies: ProjectVisualServiceDependencies,
): Readonly<ProjectVisualService> {
	const videoVisuals = new Map<string, Readonly<VideoVisualRecord>>();
	const activeVideoReads = new Map<string, VideoActivationRead>();
	const previewDemand = new Map<string, VideoVisualPreviewDemand>();
	const pendingRetirements = new Set<Promise<void>>();
	const documentHasVideo = createVideoVisualDocumentMembership();
	const { sourceFrequencyAnalysis, clipFrequencyWindow } = createProjectVisualFrequencyReaders(dependencies);
	const picturePlayback = createVideoPicturePlaybackUrls(dependencies.url);
	let disposed = false;
	let disposePromise: Promise<void> | null = null;
	let retainedLookup: {
		readonly project: ProjectVisualProject;
		readonly lookup: ReturnType<typeof createProjectVisualLookup>;
		visibleClips?: ReturnType<typeof createVisibleClipQuery>;
	} | null = null;
	const synchronizeVideoSources = createVideoVisualMediaSynchronizer(
		() => {
			const project = dependencies.getProject();
			if (!project || !dependencies.immutableGenerations) return project?.sources ?? [];
			const { source } = projectLookup(project);
			return Array.from(previewDemand.keys(), source);
		}, videoVisuals, previewDemand, revokeVideoVisual, activateVideoSource, dependencies.immutableGenerations,
	);
	return Object.freeze({
		publishVideoSourceDerivative: createVideoVisualDerivativePublisher(
			id => readProjectSource(dependencies.getProject(), id), videoVisuals, dependencies.url,
		),
		synchronizeVideoSources,
		getClipVisualData,
		getProjectBinClipVisualData,
		getVideoSourceVisualData,
		activateVideoSource,
		revokeVideoVisual,
		revokeVideoVisuals,
		waitForVideoActivations,
		projectBinClips,
		allProjectClips,
		hasMissingTimelineSources,
		getVisibleClips,
		dispose,
	});

	function getClipVisualData(clipId: string): Readonly<ClipVisualData> | null {
		const project = dependencies.getProject();
		if (!project) return null;
		if (dependencies.immutableGenerations) return readIndexedClipVisual(project, projectLookup(project), clipId);
		const clip = project.clips.find((candidate) => candidate.id === clipId);
		return clip ? clipVisualData(project, clip, findSource(project, clip.sourceId), findClipTrack(project, clip.id)) : null;
	}

	function clipVisualData(project: ProjectVisualProject, clip: ProjectVisualClip, source: ProjectVisualSource | null, track: ProjectVisualTrack | null): Readonly<ClipVisualData> {
		const record = clip.kind === 'video' ? readBoundVideoVisual(source) : undefined;
		const video = record?.visual;
		const pcmWindow = dependencies.waveformPcmWindows.get(String(clip.id));
		const peakWindow = dependencies.waveformPeakWindows?.get(String(clip.id));
		const frequencyAnalysis = sourceFrequencyAnalysis(project, source);
		const frequencyWindow = clipFrequencyWindow(project, clip, source);
		const prepareSpectrogramPcm = source ? dependencies.prepareSpectrogramPcm?.(project, clip, source) : undefined;
		return Object.freeze({
			clip,
			...(prepareSpectrogramPcm ? { prepareSpectrogramPcm } : {}),
			track,
			source,
			buffer: dependencies.sourceBuffers.get(clip.sourceId) ?? null,
			peaks: dependencies.sourcePeaks.get(clip.sourceId) ?? null,
			...(frequencyAnalysis ? { frequencyAnalysis } : {}),
			...(frequencyWindow ? { frequencyWindow } : {}),
			available: Boolean(source && (!dependencies.missingSourceIds.has(source.id)
				|| video?.mediaKind === 'proxy' || video?.mediaKind === 'composition')),
			mediaUrl: record?.picturePlaybackUrl ?? video?.mediaUrl ?? null,
			posterUrl: video?.posterUrl ?? null,
			thumbnails: video?.thumbnails ?? Object.freeze([]),
			...(video?.mediaKind ? { mediaKind: video.mediaKind } : {}),
			...(pcmWindow === undefined ? {} : { pcmWindow }),
			...(peakWindow === undefined ? {} : { peakWindow }),
		});
	}

	function getProjectBinClipVisualData(clipId: string): Readonly<ClipVisualData> | null {
		const project = dependencies.getProject();
		if (!project) return null;
		const lookup = dependencies.immutableGenerations ? projectLookup(project) : null;
		const clips = lookup ? null : readProjectBinClips(project);
		const clip = lookup ? lookup.binClip(clipId) : clips?.find((candidate) => candidate.id === clipId);
		if (!clip) return null;
		const sourceById = (id: string) => lookup ? lookup.source(id) : findSource(project, id);
		const source = sourceById(clip.sourceId);
		const compound = hasProjectBinMediaAuthority(project);
		const item = compound ? lookup?.binItem(clip.binItemId) : undefined;
		const itemClips = item?.itemClips ?? (compound && clips ? clips.filter((candidate) => candidate.binItemId === clip.binItemId) : [clip]);
		const videoClip = item ? item.videoClip : itemClips.find((candidate) => candidate.kind === 'video') ?? null;
		const videoSource = videoClip?.sourceId === clip.sourceId ? source : videoClip && sourceById(videoClip.sourceId);
		const record = readBoundVideoVisual(videoSource);
		const video = record?.visual;
		const frequencyAnalysis = sourceFrequencyAnalysis(project, source);
		const frequencyWindow = clipFrequencyWindow(project, clip, source);
		const prepareSpectrogramPcm = source ? dependencies.prepareSpectrogramPcm?.(project, clip, source) : undefined;
		return Object.freeze({
			clip,
			...(prepareSpectrogramPcm ? { prepareSpectrogramPcm } : {}),
			track: null,
			source,
			buffer: dependencies.sourceBuffers.get(clip.sourceId) ?? null,
			peaks: dependencies.sourcePeaks.get(clip.sourceId) ?? null,
			...(frequencyAnalysis ? { frequencyAnalysis } : {}),
			...(frequencyWindow ? { frequencyWindow } : {}),
			available: Boolean(source && (!dependencies.missingSourceIds.has(source.id)
				|| video?.mediaKind !== undefined)),
			...(source && dependencies.offlineLinkedSourceIds?.size
				&& itemClips.some(({ sourceId }) => dependencies.missingSourceIds.has(sourceId))
				&& itemClips.every(({ sourceId }) => !dependencies.missingSourceIds.has(sourceId)
					|| dependencies.offlineLinkedSourceIds?.has(sourceId))
				? { canRecoverOfflineMedia: true } : {}),
			...(videoClip ? {
				itemClips: item ? itemClips : Object.freeze(itemClips),
				videoClip,
				mediaUrl: (videoSource?.characteristics?.audioStreams?.length === 0 ? record?.picturePlaybackUrl : null)
					?? video?.mediaUrl ?? null,
				posterUrl: video?.posterUrl ?? null,
				thumbnails: video?.thumbnails ?? Object.freeze([]),
				...(video?.mediaKind ? { mediaKind: video.mediaKind } : {}),
			} : {}),
		});
	}

	function getVideoSourceVisualData(sourceId: string, options?: Readonly<{ sourceMonitor?: boolean }>): Readonly<VideoSourceVisualData> | null {
		const source = readProjectSource(dependencies.getProject(), sourceId);
		if (!source || source.kind !== 'video') return null;
		const record = readBoundVideoVisual(source);
		const visual = record?.visual;
		return Object.freeze({
			source,
			...(options?.sourceMonitor && record?.sourceMonitorBlob ? { sourceMonitorBlob: record.sourceMonitorBlob } : {}),
			available: !dependencies.missingSourceIds.has(source.id) || visual?.mediaKind === 'proxy' || visual?.mediaKind === 'composition',
			mediaUrl: record?.picturePlaybackUrl ?? visual?.mediaUrl ?? null,
			posterUrl: visual?.posterUrl ?? null,
			thumbnails: visual?.thumbnails ?? Object.freeze([]),
			...(visual?.mediaKind ? { mediaKind: visual.mediaKind } : {}),
		});
	}

	function readBoundVideoVisual(source: ProjectVisualSource | null | undefined) {
		if (source?.kind !== 'video') return undefined;
		const record = videoVisuals.get(source.id);
		if (!record || (dependencies.immutableGenerations && record.source === source)) return record;
		if (record.mediaIdentity !== videoVisualMediaIdentity(source)) return undefined;
		return record.derivativesOnly || record.previewMetadataIdentity === videoVisualPreviewMetadataIdentity(source) ? record : undefined;
	}

	function activateVideoSource(source: ProjectVisualSource, options: VideoVisualActivationOptions = {}) {
		const operation: VideoActivationRead = { urls: [], lease: null, retirement: new AbortController() };
		operation.result = prepareVideoSource(source, options, operation);
		return operation.result;
	}

	async function prepareVideoSource(
		source: ProjectVisualSource,
		options: VideoVisualActivationOptions,
		operation: VideoActivationRead,
	): Promise<Readonly<VideoVisual> | null> {
		if (disposed) return null;
		throwIfAborted(options.signal);
		const mediaIdentity = videoVisualMediaIdentity(source);
		const previewMetadataIdentity = videoVisualPreviewMetadataIdentity(source);
		const entry = videoVisuals.get(source.id);
		const project = dependencies.getProject();
		const previousSource = dependencies.immutableGenerations ? readProjectSource(project, source.id) : undefined;
		const projectId = project?.id;
		const projectToken = projectId ? dependencies.captureProject(projectId) : null;
		const isCurrent = () => {
			throwIfAborted(options.signal);
			return isActivationCurrent(source, operation, project, projectToken, previousSource);
		};
		const previous = activeVideoReads.get(source.id);
		const demand: VideoVisualPreviewDemand = {
			source, mediaIdentity, previewMetadataIdentity, state: 'pending',
			previouslyPlayable: previewDemand.get(source.id)?.previouslyPlayable === true,
			documentOwned: previousSource === undefined ? documentHasVideo(project?.sources, source.id) : previousSource?.kind === 'video',
		};
		previewDemand.set(source.id, demand);
		activeVideoReads.set(source.id, operation);
		const onAbort = () => { startCandidateCleanup(operation); };
		options.signal?.addEventListener('abort', onAbort, { once: true });
		try {
			if (previous) await joinCleanups(retireCandidate(previous));
			const { prepareVideoVisual } = await import('./internal/video-visual-activation.ts');
			if (!isCurrent()) return null;
			const retainDerivatives = entry?.derivativesOnly === true && entry.mediaIdentity === mediaIdentity;
			const prepared = await prepareVideoVisual({
				dependencies, project, source, options, retainDerivatives, ownedUrls: operation.urls, picturePlayback, isCurrent,
				retirementSignal: operation.retirement.signal,
				leaseOriginal(lease) {
					operation.lease = lease;
					if (options.signal?.aborted || activeVideoReads.get(source.id) !== operation) startCandidateCleanup(operation);
				},
				originalLease: () => operation.lease,
				releaseOriginal: () => releaseCandidate(operation),
			});
			if (!prepared || !isCurrent()) return null;
			const { timingIndex, visual: preparedVisual, ...playback } = prepared;
			const retain = retainDerivatives && preparedVisual.mediaKind !== 'composition';
			if (!retain) await dropVisual(source.id);
			if (!isCurrent()) return null;
			const retained = retain ? videoVisuals.get(source.id) : null;
			const visual = retained ? Object.freeze({
				...preparedVisual,
				posterUrl: retained.visual.posterUrl ?? preparedVisual.posterUrl,
				thumbnails: retained.visual.thumbnails,
			}) : preparedVisual;
			if (!visual.mediaKind && visual.mediaUrl) reportOriginalAvailable(source.id, mediaIdentity);
			const timingLease = timingIndex ? acquireVideoTimingIndex(source, timingIndex) : undefined;
			videoVisuals.set(source.id, Object.freeze({
				...playback, source, mediaIdentity, previewMetadataIdentity, visual,
				objectUrls: Object.freeze([...(retained?.objectUrls ?? []), ...operation.urls]),
				linkedPlaybackLease: operation.lease, timingLease,
			}));
			operation.urls.length = 0;
			operation.lease = null;
			demand.state = 'ready'; demand.previouslyPlayable = true;
			return visual;
		} catch (error) {
			let primary = error;
			try { throwIfAborted(options.signal); } catch (abortError) { primary = abortError; }
			return await failActivation(primary, operation);
		} finally {
			options.signal?.removeEventListener('abort', onAbort);
			if (activeVideoReads.get(source.id) === operation) activeVideoReads.delete(source.id);
			if (demand.state === 'pending') demand.state = demand.previouslyPlayable ? 'retry' : 'inactive';
			await releaseCandidate(operation);
		}
	}

	async function waitForVideoActivations(sourceIds: readonly string[], signal?: AbortSignal): Promise<void> {
		while (true) {
			throwIfAborted(signal);
			const pending = sourceIds.filter(sourceId => activeVideoReads.has(sourceId));
			if (!pending.length) return;
			await Promise.all(pending.map(sourceId => waitForActivation(sourceId, signal)));
		}
	}

	async function waitForActivation(sourceId: string, signal?: AbortSignal): Promise<void> {
		while (true) {
			throwIfAborted(signal);
			const operation = activeVideoReads.get(sourceId);
			if (!operation?.result) return;
			const retirement = operation.retirement.signal;
			const waiting = signal ? AbortSignal.any([signal, retirement]) : retirement;
			try { await raceAbortablePromise(operation.result, waiting); }
			catch (error) { if (!retirement.aborted || error !== retirement.reason) throw error; }
		}
	}

	function reportOriginalAvailable(sourceId: string, mediaIdentity: string): void {
		if (!dependencies.missingSourceIds.has(sourceId) && !dependencies.offlineLinkedSourceIds?.has(sourceId)) return;
		const project = dependencies.getProject();
		const live = project && findSource(project, sourceId);
		if (live?.kind === 'video' && videoVisualMediaIdentity(live) === mediaIdentity) {
			dependencies.onVideoOriginalAvailable?.(sourceId);
		}
	}

	async function revokeVideoVisual(
		sourceId: string,
		expectedMediaUrl?: string | null,
		options?: VideoVisualRetirementOptions,
	): Promise<boolean> {
		const current = videoVisuals.get(sourceId);
		if (expectedMediaUrl !== undefined && current?.visual.mediaUrl !== expectedMediaUrl
			&& current?.picturePlaybackUrl !== expectedMediaUrl) return false;
		const operation = activeVideoReads.get(sourceId);
		activeVideoReads.delete(sourceId);
		const demand = previewDemand.get(sourceId);
		if (demand?.state === 'pending' || demand?.state === 'retry') demand.state = 'inactive';
		const project = dependencies.getProject();
		const source = options?.retainDerivatives && project ? findSource(project, sourceId) : null;
		const cleanup = dropVisual(sourceId, Boolean(source && current?.mediaIdentity === videoVisualMediaIdentity(source)));
		if (operation) await joinCleanups([cleanup, ...retireCandidate(operation)]);
		return cleanup;
	}

	async function revokeVideoVisuals(): Promise<void> {
		retainedLookup = null;
		previewDemand.clear();
		const operations = [...activeVideoReads.values()];
		activeVideoReads.clear();
		const records = [...videoVisuals.values()];
		videoVisuals.clear();
		await joinCleanups([...pendingRetirements, ...records.map(cleanupRecord), ...operations.flatMap(retireCandidate)]);
	}
	function projectBinClips(
		project: ProjectVisualProject | null = dependencies.getProject(),
	): readonly ProjectVisualClip[] {
		return readProjectBinClips(project);
	}

	function allProjectClips(
		project: ProjectVisualProject | null = dependencies.getProject(),
	): readonly ProjectVisualClip[] {
		return Object.freeze([...(project?.clips || []), ...projectBinClips(project)]);
	}

	function hasMissingTimelineSources(
		project?: TimelineSourceInventory | null,
		options: MissingTimelineSourceOptions = {},
	): boolean {
		if (!dependencies.missingSourceIds.size) return false;
		const current = project === undefined || dependencies.immutableGenerations ? dependencies.getProject() : null;
		const inventory = project === undefined ? current : project;
		if (!inventory) return false;
		const needsSource = options.audioOnly || options.allowOfflineAudio || options.allowVerifiedVideoProxy;
		let sourceById: ReadonlyMap<string, TimelineSourceInventory['sources'][number]> | undefined;
		const lookupSource = (id: string) => {
			if (dependencies.immutableGenerations && current === inventory) return projectLookup(current).source(id) ?? undefined;
			return (sourceById ??= new Map((inventory.sources || []).map(item => [item.id, item]))).get(id);
		};
		return (inventory.clips || []).some(({ sourceId, kind }) => {
			if (!dependencies.missingSourceIds.has(sourceId) || options.excludedSourceIds?.has(sourceId)
				|| (options.audioOnly && !isAudioMediaKind(kind))
				|| (options.allowOfflineLinkedMedia && dependencies.offlineLinkedSourceIds?.has(sourceId))) return false;
			const composition = videoVisuals.get(sourceId)?.visual.mediaKind === 'composition';
			const source = needsSource || composition ? lookupSource(sourceId) : undefined;
			return (!options.audioOnly || isAudioMediaKind(source?.kind))
				&& (!options.allowOfflineAudio || !isOfflineInterchangeAudioSource(source))
				&& (!options.allowVerifiedVideoProxy || !hasCurrentVerifiedProxy(source))
				&& (!composition || readBoundVideoVisual(source as ProjectVisualSource | undefined)?.visual.mediaKind !== 'composition');
		});
	}

	function hasCurrentVerifiedProxy(source: TimelineSourceInventory['sources'][number] | undefined): boolean {
		if (source?.kind !== 'video') return false;
		return previewDemand.get(source.id)?.state === 'ready' && readBoundVideoVisual(source as ProjectVisualSource)?.visual.mediaKind === 'proxy';
	}

	function getVisibleClips(options: Readonly<{
		startFrame?: number;
		endFrame?: number;
		overscanFrames?: number;
	}> = {}): readonly (Readonly<ClipVisualData> | null)[] {
		const project = dependencies.getProject();
		if (!project) return Object.freeze([]);
		const lookup = projectLookup(project);
		const generation = retainedLookup?.project === project ? retainedLookup : null;
		const visibleClips = generation?.visibleClips ?? createVisibleClipQuery(resolveRuntimeTimelineClips(project as RuntimeClipProject));
		if (generation) generation.visibleClips = visibleClips;
		const startFrame = Math.max(0, Number.isSafeInteger(options.startFrame) ? options.startFrame || 0 : 0);
		const endFrame = Math.max(
			startFrame,
			Number.isSafeInteger(options.endFrame) ? options.endFrame || 0 : dependencies.projectDurationFrames(project),
		);
		const overscanFrames = Math.max(
			0,
			Number.isSafeInteger(options.overscanFrames)
				? options.overscanFrames || 0
				: endFrame - startFrame,
		);
		const visibleStart = Math.max(0, startFrame - overscanFrames);
		const visibleEnd = endFrame + overscanFrames;
		return Object.freeze(visibleClips(visibleStart, visibleEnd).map(id => readIndexedClipVisual(project, lookup, id)));
	}

	function readProjectSource(project: ProjectVisualProject | null, id: string): ProjectVisualSource | null {
		return project && (dependencies.immutableGenerations ? projectLookup(project).source(id) : findSource(project, id));
	}

	function projectLookup(project: ProjectVisualProject) {
		if (!dependencies.immutableGenerations) return createProjectVisualLookup(project);
		if (retainedLookup?.project !== project) {
			const source = retainedLookup?.project.sources === project.sources ? retainedLookup.lookup.source : undefined;
			retainedLookup = { project, lookup: createProjectVisualLookup(project, source) };
		}
		return retainedLookup.lookup;
	}

	function readIndexedClipVisual(project: ProjectVisualProject, lookup: ReturnType<typeof createProjectVisualLookup>, clipId: string) {
		const clip = lookup.clip(clipId);
		return clip ? clipVisualData(project, clip, lookup.source(clip.sourceId), lookup.track(clip.id)) : null;
	}

	function dispose(): Promise<void> {
		if (disposePromise) return disposePromise;
		disposed = true;
		disposePromise = revokeVideoVisuals();
		void disposePromise.catch(() => undefined);
		return disposePromise;
	}

	function isActivationCurrent(
		source: ProjectVisualSource,
		operation: VideoActivationRead,
		project: ProjectVisualProject | null,
		projectToken: unknown,
		previousSource: ProjectVisualSource | null | undefined,
	): boolean {
		if (disposed || activeVideoReads.get(source.id) !== operation) return false;
		if (projectToken !== null) dependencies.assertProject(projectToken);
		const liveProject = dependencies.getProject();
		if (liveProject?.id !== project?.id) return false;
		if (!project || !liveProject || liveProject.sources === project.sources) return true;
		const previous = previousSource === undefined ? findSource(project, source.id) : previousSource;
		const live = readProjectSource(liveProject, source.id);
		// An import may still be staged. Once the document has that ID, its
		// source must agree with the snapshot or the media being staged.
		if (!previous && !live) return true;
		const expected = previous ?? source;
		return live === expected || Boolean(live && live.kind === expected.kind
			&& videoVisualMediaIdentity(live) === videoVisualMediaIdentity(expected)
			&& sameVideoVisualPreviewMetadata(expected, live));
	}

	async function dropVisual(sourceId: string, preserveDerivatives = false): Promise<boolean> {
		const record = videoVisuals.get(sourceId);
		if (!record) return false;
		const retained = preserveDerivatives ? retainVideoVisualDerivatives(record) : null;
		if (retained) videoVisuals.set(sourceId, retained);
		else videoVisuals.delete(sourceId);
		record.timingLease?.release();
		const retiredUrls = retained ? record.objectUrls.filter(url => !retained.objectUrls.includes(url)) : record.objectUrls;
		await cleanupOwnedResources(retiredUrls, record.linkedPlaybackLease);
		return true;
	}

	function releaseCandidate(operation: VideoActivationRead): Promise<void> {
		return joinCleanups(takeCandidateCleanups(operation));
	}

	function startCandidateCleanup(operation: VideoActivationRead): void {
		if (!operation.lease && !operation.urls.length) return;
		const lease = operation.lease;
		operation.lease = null;
		const cleanup = cleanupOwnedResources(operation.urls.splice(0), lease);
		(operation.cleanups ??= []).push(cleanup);
		void cleanup.catch(() => undefined);
	}

	function takeCandidateCleanups(operation: VideoActivationRead): Promise<void>[] {
		startCandidateCleanup(operation);
		const cleanups = operation.cleanups ?? [];
		delete operation.cleanups;
		return cleanups;
	}

	function retireCandidate(operation: VideoActivationRead): Promise<void>[] {
		operation.retirement.abort();
		return takeCandidateCleanups(operation);
	}

	async function failActivation(error: unknown, operation: VideoActivationRead): Promise<never> {
		const cleanupFailure = await releaseCandidate(operation).catch((cleanupError: unknown) =>
			new AggregateError([error, cleanupError], 'Video visual activation and cleanup both failed.', { cause: error }));
		throw cleanupFailure ?? error;
	}

	async function joinCleanups(cleanups: readonly Promise<unknown>[]): Promise<void> {
		const errors: unknown[] = [];
		for (const result of await Promise.allSettled(new Set(cleanups))) {
			if (result.status === 'rejected') errors.push(result.reason);
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, 'Multiple video visual cleanups failed.');
	}

	function cleanupRecord(record: Readonly<VideoVisualRecord>): Promise<void> {
		record.timingLease?.release();
		return cleanupOwnedResources(record.objectUrls, record.linkedPlaybackLease);
	}

	function cleanupOwnedResources(
		urls: readonly string[],
		lease: LinkedVideoPlaybackLease | null,
	): Promise<void> {
		if (!urls.length && !lease) return Promise.resolve();
		const cleanup = Promise.resolve().then(async () => {
			const errors: unknown[] = [];
			for (const url of new Set(urls)) {
				try { picturePlayback.revoke(url); } catch (error) { errors.push(error); }
			}
			try { await lease?.release(); } catch (error) { errors.push(error); }
			if (errors.length === 1) throw errors[0];
			if (errors.length > 1) throw new AggregateError(errors, 'Video visual resource cleanup failed.');
		}).finally(() => { pendingRetirements.delete(cleanup); });
		pendingRetirements.add(cleanup);
		return cleanup;
	}
}

function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	if (signal.reason !== undefined) throw signal.reason;
	if (typeof DOMException === 'function') throw new DOMException('Video visual activation cancelled.', 'AbortError');
	const error = new Error('Video visual activation cancelled.');
	error.name = 'AbortError';
	throw error;
}
function findSource(project: ProjectVisualProject, sourceId: string): ProjectVisualSource | null {
	return project.sources.find((source) => source.id === sourceId) ?? null;
}
function findClipTrack(project: ProjectVisualProject, clipId: string): ProjectVisualTrack | null {
	return project.tracks.find((track) => track.clipIds?.includes(clipId)) ?? null;
}
