/* SPDX-License-Identifier: AGPL-3.0-only */

import type { VideoDerivativeInput } from '../../../storage/video-derivative-repository.ts';
import type { ObjectUrlPort, ProjectVisualSource, ProjectVisualStore, VideoDerivative, VideoThumbnail, VideoVisual, VideoVisualRecord } from '../project-visual-types.ts';
import { videoVisualMediaIdentity } from './video-visual-media-sync.ts';
import { readVideoVisualResource } from './video-visual-resource-read.ts';

/** Append live preview pixels without reloading the original or existing derivatives. */
export function createVideoVisualDerivativePublisher(
	getSources: () => readonly ProjectVisualSource[],
	records: Map<string, Readonly<VideoVisualRecord>>,
	url: ObjectUrlPort,
): (source: ProjectVisualSource, derivative: VideoDerivativeInput) => boolean {
	return (source, derivative) => {
		const current = getSources().find(candidate => candidate.id === source.id);
		const record = records.get(source.id);
		const mediaIdentity = videoVisualMediaIdentity(source);
		if (!current || record?.mediaIdentity !== mediaIdentity || videoVisualMediaIdentity(current) !== mediaIdentity) return false;
		if (!(derivative.blob instanceof Blob) || !['poster', 'thumbnail'].includes(derivative.type ?? '')) return false;
		const timestamp = derivative.timestamp ?? 0;
		if (!Number.isFinite(timestamp) || timestamp < 0) return false;
		const objectUrl = url.createObjectURL(derivative.blob);
		if (!objectUrl) return false;
		const { visual } = record;
		const replaced = derivative.type === 'poster' ? visual.posterUrl
			: visual.thumbnails.find(frame => frame.timestampSeconds === timestamp)?.url;
		const thumbnails = derivative.type === 'poster' ? visual.thumbnails : Object.freeze([
			...visual.thumbnails.filter(frame => frame.timestampSeconds !== timestamp),
			Object.freeze({ sourceTimeSeconds: timestamp, timestampSeconds: timestamp, url: objectUrl,
				...(typeof derivative.metadata?.width === 'number' ? { width: derivative.metadata.width } : {}),
				...(typeof derivative.metadata?.height === 'number' ? { height: derivative.metadata.height } : {}),
			}),
		].sort((left, right) => left.timestampSeconds - right.timestampSeconds));
		const posterUrl = derivative.type === 'poster' || visual.posterUrl === replaced ? objectUrl
			: visual.posterUrl ?? objectUrl;
		// A poster may borrow a thumbnail URL until a real poster arrives.
		const keepReplaced = replaced && thumbnails.some(frame => frame.url === replaced);
		records.set(source.id, Object.freeze({
			...record, visual: Object.freeze({ ...visual, posterUrl, thumbnails }),
			objectUrls: Object.freeze([...record.objectUrls.filter(value => !replaced || keepReplaced || value !== replaced), objectUrl]),
		}));
		if (replaced && !keepReplaced) url.revokeObjectURL(replaced);
		return true;
	};
}

/** Keep published image URLs available while the same original changes playback carriers. */
export function retainVideoVisualDerivatives(record: Readonly<VideoVisualRecord>): Readonly<VideoVisualRecord> | null {
	const { posterUrl, thumbnails } = record.visual;
	if (!posterUrl && !thumbnails.length) return null;
	const imageUrls = new Set([posterUrl, ...thumbnails.map(({ url }) => url)]);
	return Object.freeze({
		mediaIdentity: record.mediaIdentity, derivativesOnly: true,
		visual: Object.freeze({ mediaUrl: null, posterUrl, thumbnails }),
		objectUrls: Object.freeze(record.objectUrls.filter(url => imageUrls.has(url))),
		linkedPlaybackLease: null,
	});
}

function readPreviewDerivative(value: unknown): VideoDerivative | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)
		|| !('type' in value) || typeof value.type !== 'string') {
		throw new TypeError('Stored video derivative metadata is invalid.');
	}
	if (value.type !== 'poster' && value.type !== 'thumbnail') return null;
	const optionalNumber = (key: 'timestamp' | 'width' | 'height'): number | undefined => {
		if (!(key in value)) return undefined;
		const field: unknown = Reflect.get(value, key);
		if (field === undefined) return undefined;
		if (typeof field !== 'number' || !Number.isFinite(field)) {
			throw new TypeError(`Stored video derivative ${key} is invalid.`);
		}
		return field;
	};
	return { ...value, type: value.type, timestamp: optionalNumber('timestamp'),
		width: optionalNumber('width'), height: optionalNumber('height') };
}

export async function loadStoredVideoVisualDerivatives(options: Readonly<{
	store: ProjectVisualStore;
	url: ObjectUrlPort;
	source: ProjectVisualSource;
	projectId: string | null;
	linkedBinding: unknown;
	ownedUrls: string[];
	isCurrent(): boolean;
}>): Promise<Pick<VideoVisual, 'posterUrl' | 'thumbnails'> | null> {
	const { store, url, source, projectId, linkedBinding, ownedUrls, isCurrent } = options;
	const sourceId = source.storageKey || source.id;
	const linked = linkedBinding !== null && projectId && store.listLinkedVideoDerivatives && store.loadLinkedVideoDerivative
		? { projectId, list: store.listLinkedVideoDerivatives, load: store.loadLinkedVideoDerivative } : null;
	const derivatives = await readVideoVisualResource(() => linked
		? linked.list.call(store, linked.projectId, source, linkedBinding)
		: store.listVideoDerivatives(sourceId), isCurrent);
	if (!derivatives || !isCurrent()) return null;
	const posterCandidates: VideoDerivative[] = [];
	const thumbnails: VideoThumbnail[] = [];
	const displayedTimestamps = new Set<number>();
	for (const storedDerivative of derivatives) {
		const derivative = readPreviewDerivative(storedDerivative);
		if (!derivative) continue;
		if (derivative.type === 'poster') {
			posterCandidates.push(derivative);
			continue;
		}
		const timestampSeconds = Number(derivative.timestamp) || 0;
		// Timeline lookup and bin fallback already use the first picture at a timestamp.
		if (displayedTimestamps.has(timestampSeconds)) continue;
		const blob = await loadBody(derivative);
		if (!isCurrent()) return null;
		const objectUrl = allocateBody(blob);
		if (!objectUrl) continue;
		displayedTimestamps.add(timestampSeconds);
		thumbnails.push(Object.freeze({ sourceTimeSeconds: timestampSeconds, timestampSeconds,
			url: objectUrl, width: derivative.width, height: derivative.height }));
	}
	// The last available stored poster wins.
	let posterUrl: string | null = null;
	for (let index = posterCandidates.length - 1; index >= 0; index -= 1) {
		const blob = await loadBody(posterCandidates[index]!);
		if (!isCurrent()) return null;
		posterUrl = allocateBody(blob);
		if (posterUrl) break;
	}
	return { posterUrl, thumbnails };

	function loadBody(derivative: VideoDerivative) {
		return readVideoVisualResource(() => linked
			? linked.load.call(store, linked.projectId, source, linkedBinding, derivative)
			: store.loadVideoDerivative(sourceId, derivative), isCurrent);
	}

	function allocateBody(blob: unknown): string | null {
		if (!blob) return null;
		const objectUrl = url.createObjectURL(requireVisualBlob(blob));
		if (objectUrl) ownedUrls.push(objectUrl);
		return objectUrl || null;
	}
}

export function requireVisualBlob(value: unknown): Blob {
	if (!(value instanceof Blob)) throw new TypeError('Stored video media must be a Blob.');
	return value;
}
