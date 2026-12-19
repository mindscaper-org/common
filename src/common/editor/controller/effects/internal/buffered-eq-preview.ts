/* SPDX-License-Identifier: AGPL-3.0-only */

interface BufferedEqPreviewOptions {
	readonly context: AudioContext;
	readonly destination: AudioNode;
	readonly fullBuffer: AudioBuffer;
	readonly bandIds: ReadonlySet<string>;
	readonly isCurrent: () => boolean;
	readonly renderBand: (bandId: string, signal: AbortSignal) => Promise<AudioBuffer>;
	readonly publish: () => void;
}

/** One listening clock owns the full and isolated one-shot sources. */
export function createBufferedEqPreview(options: BufferedEqPreviewOptions) {
	const { context, destination, fullBuffer, isCurrent, renderBand, publish } = options;
	let source: AudioBufferSourceNode | null = null;
	let auditionBandId: string | null = null;
	let startedAt = 0;
	let pending: AbortController | null = null;

	const preview = {
		onended: null as (() => void) | null,
		get bufferedAuditionBandId() { return auditionBandId; },
		start() {
			startedAt = context.currentTime;
			replace(fullBuffer, startedAt, 0);
		},
		stop,
		disconnect: stop,
		audition,
	};
	return preview;

	function stop() {
		cancelPending();
		const previous = source;
		source = null;
		if (previous) retire(previous);
	}

	function cancelPending() {
		pending?.abort();
		pending = null;
	}

	function replace(buffer: AudioBuffer, now: number, offset: number) {
		const next = context.createBufferSource();
		next.buffer = buffer;
		next.onended = () => {
			if (source !== next) return;
			source = null;
			cancelPending();
			next.disconnect();
			preview.onended?.();
		};
		try {
			next.connect(destination);
			next.start(now, offset);
		} catch (error) {
			next.disconnect();
			throw error;
		}
		const previous = source;
		source = next;
		if (previous) retire(previous, now);
	}

	async function audition(bandId: string | null): Promise<boolean> {
		if (!source || !isCurrent() || (bandId !== null && !options.bandIds.has(bandId))) return false;
		cancelPending();
		if (bandId === auditionBandId) return true;
		const operation = new AbortController();
		pending = operation;
		try {
			const buffer = bandId === null ? fullBuffer : await renderBand(bandId, operation.signal);
			const now = context.currentTime;
			const offset = now - startedAt;
			if (pending !== operation || !source || !isCurrent() || offset >= fullBuffer.duration) return false;
			replace(buffer, now, offset);
			auditionBandId = bandId;
			publish();
			return true;
		} catch (error) {
			if (operation.signal.aborted || !isCurrent()) return false;
			throw error;
		} finally {
			if (pending === operation) pending = null;
		}
	}
}

function retire(source: AudioBufferSourceNode, now = 0) {
	source.onended = null;
	try { source.stop(now); } catch { /* A one-shot source can end before retirement. */ }
	source.disconnect();
}
