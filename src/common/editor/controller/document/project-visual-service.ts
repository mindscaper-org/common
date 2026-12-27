/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortableRead } from '../../../foundation/abort-race.ts';
import { isAudioMediaKind, isOfflineInterchangeAudioSource } from '../../audio-media-kind.ts';
import { hasProjectBinMediaAuthority } from '../../project-schema-version.ts';
import { createProjectVisualFrequencyReaders } from './internal/project-visual-frequency-readers.ts';
import { createVideoVisualDocumentMembership, createVideoVisualMediaSynchronizer, sameVideoVisualPreviewMetadata, videoVisualMediaIdentity, type VideoVisualPreviewDemand } from './internal/video-visual-media-sync.ts';
import { createVideoVisualDerivativePublisher, requireVisualBlob, retainVideoVisualDerivatives } from './internal/video-visual-derivatives.ts';
import { createVideoPicturePlaybackUrls } from './internal/video-picture-playback-urls.ts';
import { createVideoPreviewOriginalReader } from './internal/video-preview-original-reader.ts';
import { readVideoVisualResource } from './internal/video-visual-resource-read.ts';
import {
	resolveRuntimeProjectProjection,
	type RuntimeClipProject,
} from '../../runtime-clip-projection.ts';
import { loadVideoTimingAsset } from '../../video-timing-storage.ts';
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
	const synchronizeVideoSources = createVideoVisualMediaSynchronizer(
		() => dependencies.getProject()?.sources ?? [], videoVisuals, previewDemand, revokeVideoVisual, activateVideoSource,
	);
	return Object.freeze({
		publishVideoSourceDerivative: createVideoVisualDerivativePublisher(
			() => dependencies.getProject()?.sources ?? [], videoVisuals, dependencies.url,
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
		const clip = project?.clips.find((candidate) => candidate.id === clipId) ?? null;
		if (!project || !clip) return null;
		const source = findSource(project, clip.sourceId);
		const record = clip.kind === 'video' ? videoVisuals.get(clip.sourceId) : null;
		const video = record?.visual;
		const pcmWindow = dependencies.waveformPcmWindows.get(String(clip.id));
		const peakWindow = dependencies.waveformPeakWindows?.get(String(clip.id));
		const frequencyAnalysis = sourceFrequencyAnalysis(project, source);
		const frequencyWindow = clipFrequencyWindow(project, clip, source);
		const prepareSpectrogramPcm = source ? dependencies.prepareSpectrogramPcm?.(project, clip, source) : undefined;
		return Object.freeze({
			clip,
			...(prepareSpectrogramPcm ? { prepareSpectrogramPcm } : {}),
			track: findClipTrack(project, clip.id),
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
		const clip = projectBinClips(project).find((candidate) => candidate.id === clipId) ?? null;
		if (!project || !clip) return null;
		const source = findSource(project, clip.sourceId);
		const itemClips = hasProjectBinMediaAuthority(project)
			? projectBinClips(project).filter((candidate) => candidate.binItemId === clip.binItemId)
			: [clip];
		const videoClip = itemClips.find((candidate) => candidate.kind === 'video') ?? null;
		const record = videoClip ? videoVisuals.get(videoClip.sourceId) : null;
		const video = record?.visual;
		const videoSource = videoClip?.sourceId === clip.sourceId ? source : videoClip && findSource(project, videoClip.sourceId);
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
				itemClips: Object.freeze(itemClips),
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
		const project = dependencies.getProject();
		const source = project ? findSource(project, sourceId) : null;
		if (!source || source.kind !== 'video') return null;
		const record = videoVisuals.get(source.id);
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

	function activateVideoSource(source: ProjectVisualSource, options: VideoVisualActivationOptions = {}) {
		const operation: VideoActivationRead = {};
		operation.result = prepareVideoSource(source, options, operation);
		return operation.result;
	}

	async function prepareVideoSource(
		source: ProjectVisualSource,
		{ signal, verifyOriginal = false }: VideoVisualActivationOptions,
		operation: VideoActivationRead,
	): Promise<Readonly<VideoVisual> | null> {
		if (disposed) return null;
		throwIfAborted(signal);
		const options = signal ? { signal } : {};
		const mediaIdentity = videoVisualMediaIdentity(source);
		const entry = videoVisuals.get(source.id);
		const useRetainedDerivatives = entry?.derivativesOnly && entry.mediaIdentity === mediaIdentity;
		const project = dependencies.getProject();
		const projectId = project?.id ?? null;
		const projectToken = projectId ? dependencies.captureProject(projectId) : null;
		const isCurrent = () => isActivationCurrent(source, operation, project, projectToken);
		const originals = createVideoPreviewOriginalReader({ store: dependencies.store, projectId, source, options,
			isCurrent: () => { throwIfAborted(signal); return isCurrent(); },
		});
		const previousDemand = previewDemand.get(source.id);
		const demand: VideoVisualPreviewDemand = {
			source, mediaIdentity, state: 'pending',
			previouslyPlayable: previousDemand?.previouslyPlayable === true,
			documentOwned: documentHasVideo(project?.sources, source.id),
		};
		previewDemand.set(source.id, demand);
		activeVideoReads.set(source.id, operation);
		const ownedUrls: string[] = [];
		let linkedPlaybackLease: LinkedVideoPlaybackLease | null = null;
		try {
			const resolveComposition = dependencies.resolveProductVideoSource;
			const composition = project && resolveComposition ? await readVideoVisualResource(() => resolveComposition.call(dependencies, { project, source,
				assertCurrent: () => { if (!isCurrent()) throw new DOMException('The composition preview project changed.', 'AbortError'); }, ...options }), isCurrent) : null;
			throwIfAborted(signal);
			if (!isCurrent()) return null;
			if (composition) {
				if (composition.mediaKind !== 'composition' || !composition.timingIndex) throw new TypeError('Invalid product composition source activation.');
				await dropVisual(source.id); throwIfAborted(signal);
				if (!isCurrent()) return null;
				const visual = Object.freeze({ mediaKind: composition.mediaKind, mediaUrl: null, posterUrl: null, thumbnails: Object.freeze([]) });
				const timingLease = acquireVideoTimingIndex(source, composition.timingIndex);
				videoVisuals.set(source.id, Object.freeze({ mediaIdentity, visual, objectUrls: Object.freeze([]), linkedPlaybackLease: null, timingLease }));
				demand.state = 'ready'; demand.previouslyPlayable = true;
				return visual;
			}
			const timing = source.timingAsset == null
				? null
				: await readVideoVisualResource(() => loadVideoTimingAsset(dependencies.store, source.timingAsset, {
					signal, sourceSha256: source.contentSha256,
				}), isCurrent);
			if (source.timingAsset != null) {
				throwIfAborted(signal);
				if (!isCurrent()) return null;
				if (timing?.status !== 'available' || !timing.index) throw new Error(`The video timing asset is ${timing?.status ?? 'unavailable'}.`);
			}
			const resolvePreview = dependencies.resolveProductVideoPreviewMedia;
			const productMedia = project && resolvePreview
				? await readVideoVisualResource(() => resolvePreview.call(dependencies, {
					project,
					source,
					sourceTimingIndex: timing?.index ?? null,
					hasOriginal: originals.hasOriginal,
					assertCurrent: () => {
						if (!isCurrent()) {
							throw new DOMException('The video preview project changed.', 'AbortError');
						}
					},
					...options,
				}), isCurrent)
				: null;
			throwIfAborted(signal);
			if (!isCurrent()) return cleanupLate(ownedUrls, originals.takeLease());
			if (productMedia && (productMedia.mediaKind !== 'proxy'
				|| !(productMedia.body instanceof Blob))) {
				throw new TypeError('A product video-preview media resolver returned an invalid result.');
			}
			const originalAvailable = productMedia && verifyOriginal ? await originals.hasOriginal() : undefined;
			const original = productMedia ? null : await originals.read();
			const lease = originals.takeLease();
			if (productMedia && lease) await cleanupOwnedResources([], lease);
			else linkedPlaybackLease = lease;
			throwIfAborted(signal);
			if (!isCurrent()) return cleanupLate(ownedUrls, linkedPlaybackLease);
			let mediaBlob = productMedia?.body ?? original?.body ?? null;
			const ownedOriginal = original?.owned && mediaBlob instanceof Blob ? mediaBlob : null;
			const linkedBinding = original?.linkedBinding ?? null;
			if (!mediaBlob && !linkedPlaybackLease) {
				throw new Error('The original video file is missing.');
			}
			if (mediaBlob instanceof Blob && (/^(?:video|audio)\/webm(?:;|$)/iu.test(mediaBlob.type)
				|| ('name' in mediaBlob && typeof mediaBlob.name === 'string' && /\.webm$/iu.test(mediaBlob.name)))) {
				mediaBlob = await (await import('../../video-webm-decoder-source.ts'))
					.prepareVideoWebmDecoderSource(mediaBlob, options);
				throwIfAborted(signal);
				if (!isCurrent()) {
					return cleanupLate(ownedUrls, linkedPlaybackLease);
				}
			}
			const mediaUrl = linkedPlaybackLease?.mediaUrl
				?? (mediaBlob ? dependencies.url.createObjectURL(requireVisualBlob(mediaBlob)) : null);
			if (mediaBlob && mediaUrl) ownedUrls.push(mediaUrl);
			const derivatives = useRetainedDerivatives ? { posterUrl: null, thumbnails: [] }
				: await (await import('./internal/video-visual-derivative-load.ts')).loadStoredVideoVisualDerivatives({
					store: dependencies.store, url: dependencies.url, source, projectId, linkedBinding, ownedUrls,
					isCurrent: () => {
						throwIfAborted(signal);
						return isCurrent();
					},
				});
			if (!derivatives) return cleanupLate(ownedUrls, linkedPlaybackLease);
			const picturePlaybackUrl = ownedOriginal && timing?.index && source.contentSha256
				? await picturePlayback.create(ownedOriginal, timing.index, signal) : null;
			if (picturePlaybackUrl) ownedUrls.push(picturePlaybackUrl);
			throwIfAborted(signal);
			if (!isCurrent()) {
				return cleanupLate(ownedUrls, linkedPlaybackLease);
			}
			if (!useRetainedDerivatives) await dropVisual(source.id);
			throwIfAborted(signal);
			if (!isCurrent()) {
				return cleanupLate(ownedUrls, linkedPlaybackLease);
			}
			const retained = useRetainedDerivatives ? videoVisuals.get(source.id) : null;
			const visual = Object.freeze({
				mediaUrl,
				posterUrl: retained?.visual.posterUrl ?? derivatives.posterUrl ?? derivatives.thumbnails[0]?.url ?? null,
				thumbnails: retained?.visual.thumbnails ?? Object.freeze(derivatives.thumbnails),
				...(productMedia ? { mediaKind: productMedia.mediaKind } : {}),
				...(originalAvailable === undefined ? {} : { originalAvailable }),
			});
			if (!productMedia && mediaUrl) reportOriginalAvailable(source.id, mediaIdentity);
			const timingLease = timing?.index ? acquireVideoTimingIndex(source, timing.index) : undefined;
			videoVisuals.set(source.id, Object.freeze({
				mediaIdentity, visual,
				...(picturePlaybackUrl ? { picturePlaybackUrl } : !productMedia && mediaBlob instanceof Blob
					? { sourceMonitorBlob: mediaBlob } : {}),
				objectUrls: Object.freeze([...(retained?.objectUrls ?? []), ...ownedUrls]),
				linkedPlaybackLease,
				timingLease,
			}));
			demand.state = 'ready'; demand.previouslyPlayable = true;
			return visual;
		} catch (error) {
			let primary = error;
			try { throwIfAborted(signal); } catch (abortError) { primary = abortError; }
			return await failActivation(primary, ownedUrls, linkedPlaybackLease ?? originals.takeLease());
		} finally {
			if (activeVideoReads.get(source.id) === operation) activeVideoReads.delete(source.id);
			if (demand.state === 'pending') demand.state = demand.previouslyPlayable ? 'retry' : 'inactive';
		}
	}

	async function waitForVideoActivations(sourceIds: readonly string[], signal?: AbortSignal): Promise<void> {
		while (true) {
			throwIfAborted(signal);
			const pending = sourceIds.flatMap(sourceId => {
				const result = activeVideoReads.get(sourceId)?.result;
				return result ? [result] : [];
			});
			if (!pending.length) return;
			await raceAbortableRead(() => Promise.all(pending), signal);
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
		activeVideoReads.delete(sourceId);
		const demand = previewDemand.get(sourceId);
		if (demand?.state === 'pending' || demand?.state === 'retry') demand.state = 'inactive';
		const project = dependencies.getProject();
		const source = options?.retainDerivatives && project ? findSource(project, sourceId) : null;
		return dropVisual(sourceId, Boolean(source && current?.mediaIdentity === videoVisualMediaIdentity(source)));
	}

	async function revokeVideoVisuals(): Promise<void> {
		previewDemand.clear();
		activeVideoReads.clear();
		const records = [...videoVisuals.values()];
		videoVisuals.clear();
		await cleanupRecords(records);
	}
	function projectBinClips(
		project: ProjectVisualProject | null = dependencies.getProject(),
	): readonly ProjectVisualClip[] {
		return Array.isArray(project?.projectBin?.clips) ? project.projectBin.clips : Object.freeze([]);
	}

	function allProjectClips(
		project: ProjectVisualProject | null = dependencies.getProject(),
	): readonly ProjectVisualClip[] {
		return Object.freeze([...(project?.clips || []), ...projectBinClips(project)]);
	}

	function hasMissingTimelineSources(
		project: TimelineSourceInventory | null = dependencies.getProject(),
		options: MissingTimelineSourceOptions = {},
	): boolean {
		if (!dependencies.missingSourceIds.size) return false;
		const sourceById = options.audioOnly || options.allowOfflineAudio || options.allowVerifiedVideoProxy
			? new Map((project?.sources || []).map((source) => [source.id, source]))
			: null;
		return (project?.clips || []).some((clip) => (
			(!options.audioOnly || (isAudioMediaKind(clip.kind) && isAudioMediaKind(sourceById?.get(clip.sourceId)?.kind)))
			&& !options.excludedSourceIds?.has(clip.sourceId)
			&& (!options.allowOfflineLinkedMedia || !dependencies.offlineLinkedSourceIds?.has(clip.sourceId))
			&& dependencies.missingSourceIds.has(clip.sourceId)
			&& (!options.allowOfflineAudio || !isOfflineInterchangeAudioSource(sourceById?.get(clip.sourceId)))
			&& (!options.allowVerifiedVideoProxy || !hasCurrentVerifiedProxy(sourceById?.get(clip.sourceId)))
			&& videoVisuals.get(clip.sourceId)?.visual.mediaKind !== 'composition'
		));
	}

	function hasCurrentVerifiedProxy(source: TimelineSourceInventory['sources'][number] | undefined): boolean {
		if (source?.kind !== 'video') return false;
		const demand = previewDemand.get(source.id);
		const current = source as ProjectVisualSource;
		return demand?.state === 'ready' && videoVisuals.get(source.id)?.visual.mediaKind === 'proxy'
			&& demand.mediaIdentity === videoVisualMediaIdentity(current)
			&& sameVideoVisualPreviewMetadata(demand.source, current);
	}

	function getVisibleClips(options: Readonly<{
		startFrame?: number;
		endFrame?: number;
		overscanFrames?: number;
	}> = {}): readonly (Readonly<ClipVisualData> | null)[] {
		const project = dependencies.getProject();
		if (!project) return Object.freeze([]);
		const runtimeProject = resolveRuntimeProjectProjection(project as RuntimeClipProject);
		const startFrame = Math.max(0, Number.isSafeInteger(options.startFrame) ? options.startFrame || 0 : 0);
		const defaultEndFrame = Math.max(startFrame, dependencies.projectDurationFrames(project));
		const endFrame = Math.max(
			startFrame,
			Number.isSafeInteger(options.endFrame) ? options.endFrame || 0 : defaultEndFrame,
		);
		const overscanFrames = Math.max(
			0,
			Number.isSafeInteger(options.overscanFrames)
				? options.overscanFrames || 0
				: endFrame - startFrame,
		);
		const visibleStart = Math.max(0, startFrame - overscanFrames);
		const visibleEnd = endFrame + overscanFrames;
		return Object.freeze(runtimeProject.clips
			.filter((clip) => clip.timelineStartFrame < visibleEnd
				&& clip.timelineStartFrame + clip.durationFrames > visibleStart)
			.map((clip) => getClipVisualData(String(clip.id))));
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
	): boolean {
		if (disposed || activeVideoReads.get(source.id) !== operation) return false;
		if (projectToken !== null) dependencies.assertProject(projectToken);
		const liveProject = dependencies.getProject();
		if (liveProject?.id !== project?.id) return false;
		if (!project || !liveProject || liveProject.sources === project.sources) return true;
		const previous = findSource(project, source.id);
		const live = findSource(liveProject, source.id);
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

	async function cleanupLate(
		urls: readonly string[],
		lease: LinkedVideoPlaybackLease | null,
	): Promise<null> {
		await cleanupOwnedResources(urls, lease);
		return null;
	}

	async function failActivation(
		error: unknown,
		urls: readonly string[],
		lease: LinkedVideoPlaybackLease | null,
	): Promise<never> {
		const cleanupFailure = await cleanupOwnedResources(urls, lease).catch((cleanupError: unknown) =>
			new AggregateError([error, cleanupError], 'Video visual activation and cleanup both failed.', { cause: error }));
		throw cleanupFailure ?? error;
	}

	async function cleanupRecords(records: readonly Readonly<VideoVisualRecord>[]): Promise<void> {
		const errors: unknown[] = [];
		for (const result of await Promise.allSettled([...pendingRetirements, ...records.map(cleanupRecord)])) {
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
