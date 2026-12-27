/* SPDX-License-Identifier: AGPL-3.0-only */

import type { VideoDerivativeInput } from '../../../storage/video-derivative-repository.ts';
import type { ObjectUrlPort, ProjectVisualSource, VideoVisualRecord } from '../project-visual-types.ts';
import { videoVisualMediaIdentity } from './video-visual-media-sync.ts';

/** Append live preview pixels without reloading the original or existing derivatives. */
export function createVideoVisualDerivativePublisher(
	getSource: (id: string) => ProjectVisualSource | null,
	records: Map<string, Readonly<VideoVisualRecord>>,
	url: ObjectUrlPort,
): (source: ProjectVisualSource, derivative: VideoDerivativeInput) => boolean {
	return (source, derivative) => {
		const sourceId = source.id;
		const record = records.get(sourceId);
		if (!record) return false;
		const { committedSource, mediaIdentity } = record;
		if (source !== committedSource && videoVisualMediaIdentity(source) !== mediaIdentity) return false;
		const matchesOriginal = () => {
			const current = getSource(sourceId);
			return current?.kind === 'video' && (current === committedSource || videoVisualMediaIdentity(current) === mediaIdentity);
		};
		if (!matchesOriginal()) return false;
		if (!(derivative.blob instanceof Blob) || !['poster', 'thumbnail'].includes(derivative.type ?? '')) return false;
		const timestamp = derivative.timestamp ?? 0;
		if (!Number.isFinite(timestamp) || timestamp < 0) return false;
		const objectUrl = url.createObjectURL(derivative.blob);
		if (!objectUrl) return false;
		if (records.get(sourceId) !== record || !matchesOriginal()) {
			url.revokeObjectURL(objectUrl);
			return false;
		}
		const { visual } = record;
		let { thumbnails } = visual;
		let replaced: string | null | undefined = visual.posterUrl;
		if (derivative.type === 'thumbnail') {
			let first = 0, last = thumbnails.length;
			while (first < last) {
				const middle = (first + last) >>> 1;
				if (thumbnails[middle]!.timestampSeconds < timestamp) first = middle + 1;
				else last = middle;
			}
			const existing = thumbnails[first];
			replaced = existing?.timestampSeconds === timestamp ? existing.url : undefined;
			const next = thumbnails.slice();
			next.splice(first, replaced === undefined ? 0 : 1, Object.freeze({
				sourceTimeSeconds: timestamp, timestampSeconds: timestamp, url: objectUrl,
				...(typeof derivative.metadata?.width === 'number' ? { width: derivative.metadata.width } : {}),
				...(typeof derivative.metadata?.height === 'number' ? { height: derivative.metadata.height } : {}),
			}));
			thumbnails = Object.freeze(next);
		}
		const posterUrl = derivative.type === 'poster' || visual.posterUrl === replaced ? objectUrl
			: visual.posterUrl ?? objectUrl;
		// A poster may borrow a thumbnail URL until a real poster arrives.
		const keepReplaced = replaced && thumbnails.some(frame => frame.url === replaced);
		records.set(sourceId, Object.freeze({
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
		committedSource: record.committedSource, mediaIdentity: record.mediaIdentity, derivativesOnly: true,
		visual: Object.freeze({ mediaUrl: null, posterUrl, thumbnails }),
		objectUrls: Object.freeze(record.objectUrls.filter(url => imageUrls.has(url))),
		linkedPlaybackLease: null,
	});
}

export function requireVisualBlob(value: unknown): Blob {
	if (!(value instanceof Blob)) throw new TypeError('Stored video media must be a Blob.');
	return value;
}
