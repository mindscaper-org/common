/* SPDX-License-Identifier: AGPL-3.0-only */

/** Observe fulfillment or rejection while the test controls when to await it. */
export function observeTestOutcome<Value>(work: Promise<Value>) {
	return work.then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error }),
	);
}
