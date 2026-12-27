/* SPDX-License-Identifier: AGPL-3.0-only */

import { createSourceBufferCache } from '../../../source-buffer-cache.js';
import type { SourceLifecycleWaveformPcmWindow } from './source-lifecycle-types.d.ts';

const MAXIMUM_PCM_CACHE_WINDOWS = 256;

export function createWaveformPcmWindowCache(maximumStereoWindows: number, maximumFrames: number) {
	const cache = createSourceBufferCache({
		maxBytes: maximumStereoWindows * maximumFrames * 2 * Float32Array.BYTES_PER_ELEMENT,
		estimateBytes: (window: SourceLifecycleWaveformPcmWindow) => (
			window.channels.reduce((bytes, channel) => bytes + channel.byteLength, 0)
		),
	});
	const windows: Map<string, SourceLifecycleWaveformPcmWindow> = cache;
	return Object.freeze({
		get size() { return windows.size; },
		[Symbol.iterator]: () => windows.entries(),
		keys: () => windows.keys(),
		get: (key: string): SourceLifecycleWaveformPcmWindow | undefined => cache.peek(key),
		touch(key: string) { windows.get(key); },
		clear: () => windows.clear(),
		delete: (key: string) => windows.delete(key),
		retain(key: string, window: SourceLifecycleWaveformPcmWindow): boolean {
			if (!cache.setIfFits(key, window)) return false;
			if (windows.size > MAXIMUM_PCM_CACHE_WINDOWS) {
				const oldest = windows.keys().next();
				if (!oldest.done) windows.delete(oldest.value);
			}
			return true;
		},
	});
}

export type WaveformPcmWindowCache = ReturnType<typeof createWaveformPcmWindowCache>;
