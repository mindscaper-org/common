/* SPDX-License-Identifier: AGPL-3.0-only */

import { resolveVideoSourceDisplaySize } from '../../video-source-presentation.ts';
import { isObjectValue } from '../../../foundation/object-value.ts';

/**
 * The size a preview entry should present: what the browser decoded, plus
 * whatever of the source's display geometry it left undone. Engines disagree —
 * one applies a pixel aspect ratio to the decoded size and another ignores it —
 * so the residual is resolved against the element's own reported size, and
 * cached because the render loop asks once per frame.
 */

export interface VideoPreviewDisplaySizeEntry {
	displayWidth: number;
	displayHeight: number;
}

interface DecodedVideo {
	readonly videoWidth?: number;
	readonly videoHeight?: number;
}

const CACHE_LIMIT = 64;
const IMMUTABLE_DISPLAY_FACTS = new WeakMap<object, {
	readonly characteristics: unknown;
	readonly frameRate: unknown;
	readonly serialized: string;
}>();

export type VideoPreviewDisplaySizeCache = Map<string, { width: number; height: number } | null>;

/** Record the display size one composited entry presents, or zero when it is unknown. */
export function applyVideoPreviewDisplaySize(
	cache: VideoPreviewDisplaySizeCache,
	source: unknown,
	entry: VideoPreviewDisplaySizeEntry,
	video: DecodedVideo | null | undefined,
	useSourceGeometry = false,
): void {
	const size = resolveCachedDisplaySize(cache, source, video, useSourceGeometry);
	entry.displayWidth = size?.width ?? 0;
	entry.displayHeight = size?.height ?? 0;
}

function resolveCachedDisplaySize(
	cache: VideoPreviewDisplaySizeCache,
	source: unknown,
	video: DecodedVideo | null | undefined,
	useSourceGeometry: boolean,
): { width: number; height: number } | null {
	const decodedWidth = Number(video?.videoWidth);
	const decodedHeight = Number(video?.videoHeight);
	if (!source || typeof source !== 'object' || !decodedWidth || !decodedHeight) return null;
	const value = source as Record<string, unknown>;
	// An editorial proxy changes the texture resolution, while its crop and
	// placement still address the canonical source's display coordinates.
	const width = useSourceGeometry ? Number(value.width) : decodedWidth;
	const height = useSourceGeometry ? Number(value.height) : decodedHeight;
	const facts = displayFacts(value);
	const key = `${String(value.id)}:${width}x${height}:${facts}`;
	const cached = cache.get(key);
	if (cached !== undefined) return cached;
	const size = resolveVideoSourceDisplaySize({ ...source, width, height });
	if (cache.size >= CACHE_LIMIT) cache.clear();
	cache.set(key, size);
	return size;
}

/** Freeze-admitted probe facts can skip serialization on the frame clock. */
function displayFacts(source: Readonly<Record<string, unknown>>): string {
	const characteristics = source.characteristics ?? null;
	const frameRate = source.frameRate ?? null;
	const cached = IMMUTABLE_DISPLAY_FACTS.get(source);
	if (cached && cached.characteristics === characteristics && cached.frameRate === frameRate) return cached.serialized;
	const serialized = JSON.stringify([characteristics, frameRate]);
	if (immutableJson(characteristics) && immutableJson(frameRate)) {
		IMMUTABLE_DISPLAY_FACTS.set(source, { characteristics, frameRate, serialized });
	} else if (cached) IMMUTABLE_DISPLAY_FACTS.delete(source);
	return serialized;
}

function immutableJson(value: unknown, seen = new Set<object>()): boolean {
	if (!isObjectValue(value)) return typeof value !== 'function';
	if (!Object.isFrozen(value) || 'toJSON' in value) return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	if (Array.isArray(value) ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
	if (seen.has(value)) return true;
	seen.add(value);
	return Object.values(Object.getOwnPropertyDescriptors(value)).every(descriptor => (
		'value' in descriptor && immutableJson(descriptor.value, seen)
	));
}
