/* SPDX-License-Identifier: AGPL-3.0-only */

/** The desktop picker, controller reader, and bounded XML parser share this cap. */
export const SESX_XML_MAXIMUM_BYTES = 32 * 1024 * 1024;

export interface SesxBrowserMediaRequest {
	readonly fileName: string;
	readonly missingNames: readonly string[];
	readonly signal: AbortSignal;
}

export type SesxBrowserMediaDecision =
	| Readonly<{ kind: 'files'; files: readonly File[] }>
	| Readonly<{ kind: 'offline' }>
	| Readonly<{ kind: 'cancel' }>;

export interface SesxOpenOptions {
	readonly mediaFiles?: readonly File[];
	readonly requestBrowserMedia?: (request: SesxBrowserMediaRequest) => Promise<SesxBrowserMediaDecision>;
	readonly onCompanion?: (file: File) => void;
}
