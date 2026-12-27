/* SPDX-License-Identifier: AGPL-3.0-only */

const cleanupFailures = new WeakSet<object>();

/** Identifies a media lifecycle failure that may have left staged storage behind. */
export class MediaAssetCleanupError extends AggregateError {
	constructor(errors: Iterable<unknown>, message: string) {
		super(errors, message);
		this.name = 'MediaAssetCleanupError';
		cleanupFailures.add(this);
	}

	static is(value: unknown): value is MediaAssetCleanupError {
		return value !== null && typeof value === 'object' && cleanupFailures.has(value);
	}
}
