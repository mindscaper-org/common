/* SPDX-License-Identifier: AGPL-3.0-only */

export type AbortGuard = (signal?: AbortSignal | null) => void;

/** Construct the platform cancellation error, with a fallback for non-DOM runtimes. */
export function createAbortError(message: string): Error {
	if (typeof DOMException === 'function') return new DOMException(message, 'AbortError');
	const error = new Error(message);
	error.name = 'AbortError';
	return error;
}

/** Throw an owner's cancellation error while preserving any signal-supplied reason. */
export function throwIfAborted(
	signal: AbortSignal | null | undefined,
	message: string,
): void {
	if (!signal?.aborted) return;
	if (signal.reason !== undefined) throw signal.reason;
	throw createAbortError(message);
}

/** Bind one owner's exact cancellation message without duplicating abort semantics. */
export function createAbortGuard(message: string): AbortGuard {
	return (signal) => throwIfAborted(signal, message);
}
