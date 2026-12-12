/* SPDX-License-Identifier: AGPL-3.0-only */

/** Native decode promises have no signal parameter; close on abort and retire late frames. */
export function nativeImageOperation<Value>(
	operation: () => PromiseLike<Value>, signal: AbortSignal | undefined, close: () => void,
	retireLate?: (value: Value) => void,
): Promise<Value> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const abort = (): void => {
			if (settled) return;
			settled = true;
			try { close(); } catch { /* Preserve the cancellation reason. */ }
			reject(signal?.reason ?? new DOMException('Image decode was cancelled.', 'AbortError'));
		};
		if (signal?.aborted) { abort(); return; }
		signal?.addEventListener('abort', abort, { once: true });
		let pending: PromiseLike<Value>;
		try { pending = operation(); } catch (error) {
			settled = true; signal?.removeEventListener('abort', abort); reject(error); return;
		}
		void Promise.resolve(pending).then(value => {
			signal?.removeEventListener('abort', abort);
			if (settled) { retireLate?.(value); return; }
			settled = true; resolve(value);
		}, (error: unknown) => {
			signal?.removeEventListener('abort', abort);
			if (!settled) { settled = true; reject(error); }
		}).catch(() => undefined);
	});
}
