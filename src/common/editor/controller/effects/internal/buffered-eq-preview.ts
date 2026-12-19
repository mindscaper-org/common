/* SPDX-License-Identifier: AGPL-3.0-only */

import type { EngineParametricEqPreview } from '../../../engine/public-api.ts';

interface BufferedEqPreviewOptions {
	readonly context: AudioContext;
	readonly destination: AudioNode;
	readonly fullBuffer: AudioBuffer;
	readonly bandIds: ReadonlySet<string>;
	readonly isCurrent: () => boolean;
	readonly renderBand: (bandId: string, signal: AbortSignal) => Promise<AudioBuffer>;
	readonly publish: () => void;
}

export type EqPreviewSource = Pick<EngineParametricEqPreview, 'onended' | 'start' | 'stop' | 'disconnect'>
	& Partial<Pick<EngineParametricEqPreview, 'configure' | 'onerror' | 'readSpectrum'>>;

interface EqPreviewPlaybackOptions {
	readonly context: AudioContext;
	readonly duration: number;
	readonly isCurrent: () => boolean;
	readonly hasBand: (id: string) => boolean;
	readonly createInitialSource: () => EqPreviewSource;
	readonly prepareFullSource: (signal: AbortSignal) => EqPreviewSource | Promise<EqPreviewSource | null>;
	readonly prepareBandSource: (id: string, signal: AbortSignal) => Promise<EqPreviewSource>;
	readonly publish: () => void;
}

export function createBufferedEqPreview(options: BufferedEqPreviewOptions) {
	const { context, destination, fullBuffer, isCurrent, renderBand, publish } = options;
	const createFullSource = () => createEqBufferSource(context, destination, fullBuffer);
	return createEqPreviewPlayback({
		context, duration: fullBuffer.duration, isCurrent, publish,
		hasBand: id => options.bandIds.has(id), createInitialSource: createFullSource, prepareFullSource: createFullSource,
		prepareBandSource: async (id, signal) => {
			const buffer = await renderBand(id, signal);
			signal.throwIfAborted();
			return createEqBufferSource(context, destination, buffer);
		},
	});
}

/** One listening clock owns the full and isolated one-shot sources. */
export function createEqPreviewPlayback(options: EqPreviewPlaybackOptions) {
	const { context, duration, isCurrent, publish } = options;
	let source: EqPreviewSource | null = null;
	let auditionBandId: string | null = null;
	let startedAt = 0;
	let pending: AbortController | null = null;

	const preview = {
		onended: null as (() => void) | null,
		onerror: null as ((error: unknown) => void) | null,
		get bufferedAuditionBandId() { return auditionBandId; },
		start() {
			startedAt = context.currentTime;
			const initial = options.createInitialSource();
			try { replace(initial, startedAt, 0); }
			catch (error) { retireEqPreviewSource(initial); throw error; }
		},
		stop,
		disconnect: stop,
		cancelPending,
		audition,
		configure: (params: Parameters<EngineParametricEqPreview['configure']>[0]) => source?.configure?.(params) ?? false,
		readSpectrum: (...args: Parameters<EngineParametricEqPreview['readSpectrum']>) => source?.readSpectrum?.(...args) ?? null,
	};
	return preview;

	function stop() {
		cancelPending();
		const previous = source;
		source = null;
		if (previous) retireEqPreviewSource(previous);
	}

	function cancelPending() {
		pending?.abort();
		pending = null;
	}

	function replace(next: EqPreviewSource, now: number, offset: number) {
		let preparationError: unknown = null;
		next.onended = () => {
			if (source !== next) return;
			source = null;
			cancelPending();
			next.disconnect();
			preview.onended?.();
		};
		if ('onerror' in next) next.onerror = error => {
			if (source === next) preview.onerror?.(error);
			else preparationError = error;
		};
		if (preparationError !== null) throw preparationError;
		next.start(now, offset);
		const previous = source;
		source = next;
		if (previous) retireEqPreviewSource(previous, now);
	}

	async function audition(bandId: string | null): Promise<boolean> {
		if (!source || !isCurrent() || (bandId !== null && !options.hasBand(bandId))) return false;
		cancelPending();
		if (bandId === auditionBandId) return true;
		const operation = new AbortController();
		pending = operation;
		let next: EqPreviewSource | null = null;
		try {
			next = await (bandId === null ? options.prepareFullSource(operation.signal) : options.prepareBandSource(bandId, operation.signal));
			const now = context.currentTime;
			const offset = now - startedAt;
			if (!next || pending !== operation || !source || !isCurrent() || offset >= duration) return false;
			replace(next, now, offset);
			next = null;
			auditionBandId = bandId;
			publish();
			return true;
		} catch (error) {
			if (operation.signal.aborted || !isCurrent()) return false;
			throw error;
		} finally {
			if (next) retireEqPreviewSource(next);
			if (pending === operation) pending = null;
		}
	}
}

export function createEqBufferSource(context: AudioContext, destination: AudioNode, buffer: AudioBuffer): AudioBufferSourceNode {
	const source = context.createBufferSource();
	source.buffer = buffer;
	source.connect(destination);
	return source;
}

export function retireEqPreviewSource(source: EqPreviewSource, now = 0) {
	source.onended = null;
	if ('onerror' in source) source.onerror = null;
	try { source.stop(now); } catch { /* A one-shot source can end before retirement. */ }
	try { source.disconnect(); } catch { /* A stale graph may already be detached. */ }
}
