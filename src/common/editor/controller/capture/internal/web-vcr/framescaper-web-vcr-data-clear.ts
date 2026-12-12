/* SPDX-License-Identifier: AGPL-3.0-only */

import type { WebVcrResolution, WebVcrSnapshot } from '../../../../web-vcr-domain.ts';
import type { WebVcrDispatchResult } from '../../framescaper-web-vcr-controller-types.ts';

export interface FramescaperWebVcrDataClearOptions {
	readonly resolution: WebVcrResolution;
	isCurrent(): boolean;
	releasePreview(): Promise<void>;
	requestConfirmation(): Promise<string>;
	invalidateGuest(): void;
	clear(confirmationNonce: string): PromiseLike<Readonly<WebVcrDispatchResult>>;
	reopen(resolution: WebVcrResolution): Promise<Readonly<WebVcrSnapshot>>;
	accept(snapshot: Readonly<WebVcrSnapshot>): void;
	retire(snapshot: Readonly<WebVcrSnapshot>): Promise<void>;
	restorePreview(): Promise<void>;
	warn(error: unknown): void;
}

/** Preserves the primary clear error while rebuilding authority after destructive dispatch. */
export async function clearFramescaperWebVcrBrowserData(
	options: Readonly<FramescaperWebVcrDataClearOptions>,
): Promise<void> {
	let destructive = false;
	let replacementAccepted = false;
	async function acceptReplacement(snapshot: Readonly<WebVcrSnapshot>): Promise<void> {
		replacementAccepted = snapshot.sessionId !== null && snapshot.phase !== 'closed';
		if (options.isCurrent()) options.accept(snapshot);
		else await options.retire(snapshot);
	}
	try {
		await options.releasePreview();
		if (!options.isCurrent()) return;
		const nonce = await options.requestConfirmation();
		if (!options.isCurrent()) return;
		destructive = true;
		options.invalidateGuest();
		const result = await options.clear(nonce);
		if (result.kind === 'data-clear-superseded') {
			if (options.isCurrent()) options.accept(result.snapshot);
			return;
		}
		if (result.kind !== 'snapshot') throw new Error('Web VCR browser-data clear did not return a snapshot.');
		const cleared = result.snapshot;
		if (cleared.sessionId !== null && cleared.phase !== 'closed') await acceptReplacement(cleared);
		else if (options.isCurrent()) await acceptReplacement(await options.reopen(options.resolution));
		if (options.isCurrent()) await options.restorePreview();
	} catch (primaryError) {
		if (options.isCurrent() && destructive && !replacementAccepted) {
			try { await acceptReplacement(await options.reopen(options.resolution)); }
			catch (recoveryError) { options.warn(recoveryError); }
		}
		if (options.isCurrent()) {
			try { await options.restorePreview(); }
			catch (recoveryError) { options.warn(recoveryError); }
		}
		throw primaryError;
	}
}
