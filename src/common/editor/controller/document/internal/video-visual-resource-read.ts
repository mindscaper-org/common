/* SPDX-License-Identifier: AGPL-3.0-only */

/** An obsolete media read can finish after another preview has taken ownership. */
export async function readVideoVisualResource<Value>(
	read: () => PromiseLike<Value>,
	isCurrent: () => boolean,
): Promise<Value | null> {
	try {
		return await read();
	} catch (error) {
		if (!isCurrent()) return null;
		throw error;
	}
}
