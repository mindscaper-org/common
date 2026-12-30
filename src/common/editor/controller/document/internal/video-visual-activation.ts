/* SPDX-License-Identifier: AGPL-3.0-only */

import type { VideoTimingIndex } from '../../../video-timing-asset.ts';
import { loadVideoTimingAsset } from '../../../video-timing-storage.ts';
import type {
	LinkedVideoPlaybackLease, ProjectVisualProject, ProjectVisualServiceDependencies, ProjectVisualSource,
	VideoVisual, VideoVisualActivationOptions,
} from '../project-visual-types.ts';
import type { createVideoPicturePlaybackUrls } from './video-picture-playback-urls.ts';
import { createVideoPreviewOriginalReader } from './video-preview-original-reader.ts';
import { loadStoredVideoVisualDerivatives } from './video-visual-derivative-load.ts';
import { requireVisualBlob } from './video-visual-derivatives.ts';
import { readVideoVisualResource } from './video-visual-resource-read.ts';
import { isNonBlankString } from '../../../../foundation/scalar-admission.ts';

interface PreparedVideoVisual {
	readonly visual: Readonly<VideoVisual>;
	readonly picturePlaybackUrl?: string;
	readonly sourceMonitorBlob?: Blob;
	readonly timingIndex?: VideoTimingIndex | null;
}

export async function prepareVideoVisual(input: Readonly<{
	dependencies: ProjectVisualServiceDependencies;
	project: ProjectVisualProject | null;
	source: ProjectVisualSource;
	options: VideoVisualActivationOptions;
	retirementSignal: AbortSignal;
	retainDerivatives: boolean;
	ownedUrls: string[];
	picturePlayback: ReturnType<typeof createVideoPicturePlaybackUrls>;
	isCurrent(): boolean;
	leaseOriginal(lease: LinkedVideoPlaybackLease): void;
	originalLease(): LinkedVideoPlaybackLease | null;
	releaseOriginal(): Promise<void>;
}>): Promise<PreparedVideoVisual | null> {
	const { dependencies, project, source, options: { signal, verifyOriginal }, retainDerivatives,
		ownedUrls, picturePlayback, isCurrent, leaseOriginal, originalLease, releaseOriginal } = input;
	const options = signal ? { signal } : {};
	const projectId = project?.id ?? null;
	const { store, url, resolveProductVideoSource, resolveProductVideoPreviewMedia } = dependencies;
	const composition = project && resolveProductVideoSource ? await readVideoVisualResource(() => resolveProductVideoSource.call(dependencies, {
		project, source, assertCurrent: () => assertCurrent('The composition preview project changed.'), ...options,
	}), isCurrent) : null;
	if (!isCurrent()) return null;
	if (composition) {
		if (composition.mediaKind !== 'composition' || !composition.timingIndex) throw new TypeError('Invalid product composition source activation.');
		return { timingIndex: composition.timingIndex,
			visual: Object.freeze({ mediaKind: 'composition', mediaUrl: null, posterUrl: null, thumbnails: Object.freeze([]) }) };
	}
	const timing = source.timingAsset == null ? null : await readVideoVisualResource(() => loadVideoTimingAsset(store, source.timingAsset, {
		signal, sourceSha256: source.contentSha256,
	}), isCurrent);
	if (!isCurrent()) return null;
	if (source.timingAsset != null && (timing?.status !== 'available' || !timing.index)) {
		throw new Error(`The video timing asset is ${timing?.status ?? 'unavailable'}.`);
	}
	const originals = createVideoPreviewOriginalReader({ store, projectId, source, options, isCurrent, leaseOriginal });
	const productMedia = project && resolveProductVideoPreviewMedia
		? await readVideoVisualResource(() => resolveProductVideoPreviewMedia.call(dependencies, {
			project, source, sourceTimingIndex: timing?.index ?? null, hasOriginal: originals.hasOriginal,
			assertCurrent: () => assertCurrent('The video preview project changed.'), ...options,
		}), isCurrent)
		: null;
	if (!isCurrent()) return null;
	if (productMedia && (productMedia.mediaKind !== 'proxy' || !(productMedia.body instanceof Blob))) {
		throw new TypeError('A product video-preview media resolver returned an invalid result.');
	}
	const originalAvailable = productMedia && verifyOriginal ? await originals.hasOriginal() : undefined;
	const original = productMedia ? null : await originals.read();
	if (productMedia && originalLease()) await releaseOriginal();
	if (!isCurrent()) return null;
	const lease = originalLease();
	let mediaBlob = productMedia?.body ?? original?.body ?? null;
	const ownedOriginal = original?.owned && mediaBlob instanceof Blob ? mediaBlob : null;
	if (!mediaBlob && !lease) throw new Error('The original video file is missing.');
	if (mediaBlob instanceof Blob && (/^(?:video|audio)\/webm(?:;|$)/iu.test(mediaBlob.type)
		|| ('name' in mediaBlob && typeof mediaBlob.name === 'string' && /\.webm$/iu.test(mediaBlob.name)))) {
		mediaBlob = await (await import('../../../video-webm-decoder-source.ts')).prepareVideoWebmDecoderSource(mediaBlob, options);
		if (!isCurrent()) return null;
	}
	const mediaUrl = lease?.mediaUrl ?? (mediaBlob ? url.createObjectURL(requireVisualBlob(mediaBlob)) : null);
	if (mediaBlob && mediaUrl) ownedUrls.push(mediaUrl);
	if (!isNonBlankString(mediaUrl)) throw new TypeError('Video playback requires a media URL.');
	const derivatives = retainDerivatives ? { posterUrl: null, thumbnails: [] }
		: await loadStoredVideoVisualDerivatives({
			store, url, source, projectId, linkedBinding: original?.linkedBinding ?? null, ownedUrls, isCurrent,
			signal: signal ? AbortSignal.any([signal, input.retirementSignal]) : input.retirementSignal,
		});
	if (!derivatives) return null;
	const picturePlaybackUrl = ownedOriginal && timing?.index && source.contentSha256
		? await picturePlayback.create(ownedOriginal, timing.index, signal) : null;
	if (picturePlaybackUrl) ownedUrls.push(picturePlaybackUrl);
	if (!isCurrent()) return null;
	return {
		visual: Object.freeze({
			mediaUrl, posterUrl: derivatives.posterUrl ?? derivatives.thumbnails[0]?.url ?? null,
			thumbnails: Object.freeze(derivatives.thumbnails),
			...(!!productMedia && { mediaKind: productMedia.mediaKind }),
			...(originalAvailable !== undefined && { originalAvailable }),
		}),
		...(picturePlaybackUrl ? { picturePlaybackUrl } : !productMedia && mediaBlob instanceof Blob ? { sourceMonitorBlob: mediaBlob } : {}),
		timingIndex: timing?.index,
	};

	function assertCurrent(message: string): void {
		if (!isCurrent()) throw new DOMException(message, 'AbortError');
	}
}
