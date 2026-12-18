/* SPDX-License-Identifier: AGPL-3.0-only */

import { SourceReadConnectionError } from './source-read-recovery.ts';

const REGISTRY_UNAVAILABLE = 'linked-original-registry-unavailable';

/** Registry access failed before the original's identity could be checked. */
export class LinkedOriginalRegistryUnavailableError extends SourceReadConnectionError {
	readonly code = REGISTRY_UNAVAILABLE;

	constructor(cause?: unknown) {
		super(cause, 'The linked-original locator registry is unavailable.');
		this.name = 'LinkedOriginalRegistryUnavailableError';
	}
}

/** Reconstruct the retryable error from the desktop bridge's pathless response. */
export async function readLinkedOriginalBridgeResult(value: unknown): Promise<unknown> {
	const result = await value;
	if (result === REGISTRY_UNAVAILABLE) throw new LinkedOriginalRegistryUnavailableError();
	return result;
}
