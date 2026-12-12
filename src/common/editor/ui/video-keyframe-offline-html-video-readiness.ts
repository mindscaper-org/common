/* SPDX-License-Identifier: AGPL-3.0-only */

export function waitForCurrentFrameData(
	video: EventTarget & Readonly<{ error: MediaError | null }>,
	signal: AbortSignal,
	timeoutMs: number,
): Promise<void> {
	if (signal.aborted) return Promise.reject(abortError());
	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (error?: Error): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			video.removeEventListener('loadeddata', onLoaded);
			video.removeEventListener('error', onError);
			video.removeEventListener('abort', onMediaAbort);
			signal.removeEventListener('abort', onSignalAbort);
			if (error) reject(error); else resolve();
		};
		const onLoaded = (): void => { finish(); };
		const onError = (): void => { finish(mediaError(video, 'The offline video frame data failed to load.')); };
		const onMediaAbort = (): void => { finish(new Error('The offline video frame data load was aborted.')); };
		const onSignalAbort = (): void => { finish(abortError()); };
		const timer = setTimeout(() => {
			finish(new Error(`The offline video frame data load timed out after ${String(timeoutMs)} ms.`));
		}, timeoutMs);
		video.addEventListener('loadeddata', onLoaded, { once: true });
		video.addEventListener('error', onError, { once: true });
		video.addEventListener('abort', onMediaAbort, { once: true });
		signal.addEventListener('abort', onSignalAbort, { once: true });
		if (signal.aborted) onSignalAbort();
	});
}

function mediaError(video: Readonly<{ error: MediaError | null }>, fallback: string): Error {
	return video.error === null ? new Error(fallback) : new Error(`${fallback} MediaError code ${String(video.error.code)}.`);
}

export function abortError(): DOMException {
	return new DOMException('The offline HTML video source operation was cancelled.', 'AbortError');
}
