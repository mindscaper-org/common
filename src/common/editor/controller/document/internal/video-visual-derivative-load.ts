/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortableRead } from '../../../../foundation/abort-race.ts';
import type { ObjectUrlPort, ProjectVisualSource, ProjectVisualStore, VideoDerivative, VideoThumbnail, VideoVisual } from '../project-visual-types.ts';
import { requireVisualBlob } from './video-visual-derivatives.ts';
import { readVideoVisualResource } from './video-visual-resource-read.ts';
import { isNonArrayObject } from '../../../../foundation/non-array-object.ts';
import { isFiniteNumber } from '../../../../foundation/scalar-admission.ts';

function readPreviewDerivative(value: unknown): VideoDerivative | null {
	if (!isNonArrayObject(value)
		|| !('type' in value) || typeof value.type !== 'string') {
		throw new TypeError('Stored video derivative metadata is invalid.');
	}
	if (value.type !== 'poster' && value.type !== 'thumbnail') return null;
	const optionalNumber = (key: 'timestamp' | 'width' | 'height'): number | undefined => {
		if (!(key in value)) return undefined;
		const field: unknown = Reflect.get(value, key);
		if (field === undefined) return undefined;
		if (!isFiniteNumber(field)) {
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
	signal?: AbortSignal;
	isCurrent(): boolean;
}>): Promise<Pick<VideoVisual, 'posterUrl' | 'thumbnails'> | null> {
	const { store, url, source, projectId, linkedBinding, ownedUrls, signal, isCurrent } = options;
	if (!isCurrent()) return null;
	const sourceId = source.storageKey || source.id;
	const linked = linkedBinding !== null && projectId && store.listLinkedVideoDerivatives && store.loadLinkedVideoDerivative
		? { projectId, list: store.listLinkedVideoDerivatives, load: store.loadLinkedVideoDerivative } : null;
	const derivatives = await readDerivative(() => linked
		? linked.list.call(store, linked.projectId, source, linkedBinding)
		: store.listVideoDerivatives(sourceId));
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
	thumbnails.sort((left, right) => left.timestampSeconds - right.timestampSeconds);
	return { posterUrl, thumbnails };

	function loadBody(derivative: VideoDerivative) {
		return readDerivative(() => linked
			? linked.load.call(store, linked.projectId, source, linkedBinding, derivative)
			: store.loadVideoDerivative(sourceId, derivative));
	}

	function readDerivative<Value>(read: () => PromiseLike<Value>): Promise<Value | null> {
		return readVideoVisualResource(() => raceAbortableRead(read, signal, 'immediate'), isCurrent);
	}

	function allocateBody(blob: unknown): string | null {
		if (!blob) return null;
		const objectUrl = url.createObjectURL(requireVisualBlob(blob));
		if (objectUrl) ownedUrls.push(objectUrl);
		return objectUrl || null;
	}
}
