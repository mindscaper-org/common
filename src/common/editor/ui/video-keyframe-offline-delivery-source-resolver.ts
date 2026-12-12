/* SPDX-License-Identifier: AGPL-3.0-only */

import { VideoRetimeFrameIntervalMismatch } from '../video-retime-html-video-seek-port.ts';
import {
	createVideoKeyframeOfflineHtmlVideoSourceResolver, type VideoKeyframeOfflineHtmlVideoSourceResolverOptions,
} from './video-keyframe-offline-html-video-source-resolver.ts';
import type { VideoKeyframeOfflineSourcePresentation, VideoKeyframeOfflineSourceSession } from '../video-keyframe-offline-rgba-source.ts';

/** Choose a stable drawable for the occurrence before the compositor admits it. */
export function createVideoKeyframeOfflineDeliverySourceResolver(
	options: VideoKeyframeOfflineHtmlVideoSourceResolverOptions,
): VideoKeyframeOfflineSourceSession {
	const html = createVideoKeyframeOfflineHtmlVideoSourceResolver(options);
	const packetDecoderAvailable = typeof VideoDecoder === 'function';
	const verified = new WeakSet<VideoKeyframeOfflineSourcePresentation>();
	const fallbacks = new Map<string, VideoKeyframeOfflineSourcePresentation>();
	const lifetime = new AbortController();
	const active = new Set<Promise<void>>();
	let retirement: Promise<void> | undefined;
	const { prepareDecoderSource, document, timeoutMs } = options;
	return Object.freeze<VideoKeyframeOfflineSourceSession>({
		async resolveSource(entry, request) {
			lifetime.signal.throwIfAborted();
			request.signal.throwIfAborted();
			const signal = AbortSignal.any([request.signal, lifetime.signal]);
			let finish = () => {};
			const owned = new Promise<void>(resolve => { finish = resolve; });
			active.add(owned);
			try {
				return await (packetDecoderAvailable ? resolvePicture(entry, signal) : html.resolveSource(entry, { signal }));
			} finally { active.delete(owned); finish(); }
		},
		dispose() {
			if (retirement) return retirement;
			retirement = Promise.resolve().then(async () => {
				const results = await Promise.allSettled([
					Promise.resolve().then(() => html.dispose()),
					...[...fallbacks.values()].map(async presentation => presentation.dispose()),
					...active,
				]);
				const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []);
				if (errors.length) throw new AggregateError(errors, 'Offline picture source cleanup failed.');
			}).catch((error: unknown) => { retirement = undefined; throw error; });
			lifetime.abort();
			return retirement;
		},
	});

	async function resolvePicture(entry: Readonly<Record<string, unknown>>, signal: AbortSignal) {
		const binding = fallbacks.size ? html.bindEntry(entry) : undefined;
		const existing = binding && fallbacks.get(binding.occurrenceKey);
		if (existing) return existing;
		const presentation = await html.resolveSource(entry, { signal });
		signal.throwIfAborted();
		if (verified.has(presentation)) return presentation;
		verified.add(presentation);
		const { asset, occurrenceKey } = binding ?? html.bindEntry(entry);
		if (!/^video\/(?:mp4|quicktime|x-m4v)(?:;|$)/iu.test(asset.blob.type)) return presentation;
		try {
			await presentation.present(entry, { signal });
			signal.throwIfAborted();
			return presentation;
		} catch (error) {
			signal.throwIfAborted();
			if (!(error instanceof VideoRetimeFrameIntervalMismatch)) throw error;
			await presentation.dispose();
			const { createPacketPicturePresentation } = await import('./video-keyframe-offline-packet-picture.ts');
			signal.throwIfAborted();
			const body = await prepareDecoderSource?.(asset, signal) ?? asset.blob;
			const fallback = await createPacketPicturePresentation({
				body, asset, document: document ?? globalThis.document, signal,
				useCodedAvcRaster: body === asset.blob && presentation.decodedWidth === asset.postRotationAspectWidth
					&& presentation.decodedHeight === asset.decodedHeight,
				timeoutMs: timeoutMs ?? 5_000,
				bindEntry(value) {
					const next = html.bindEntry(value);
					if (next.occurrenceKey !== occurrenceKey) throw new Error('The packet decoder received a different source occurrence.');
					return next.entry;
				},
				onClose: () => { fallbacks.delete(occurrenceKey); },
			});
			if (signal.aborted) { await fallback?.dispose(); signal.throwIfAborted(); }
			if (!fallback) throw error;
			fallbacks.set(occurrenceKey, fallback);
			return fallback;
		}
	}
}
