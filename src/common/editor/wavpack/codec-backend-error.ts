/* SPDX-License-Identifier: AGPL-3.0-only */

const backendFailures = new WeakMap<Error, boolean>();

/** Register the failure's origin while keeping the backend's original diagnostic. */
export function markWavPackBackendFailure(error: Error, retryable: boolean): Error {
	if (!backendFailures.has(error)) backendFailures.set(error, retryable);
	return error;
}

export function wavPackBackendRetryability(error: unknown): boolean | undefined {
	return error instanceof Error ? backendFailures.get(error) : undefined;
}
