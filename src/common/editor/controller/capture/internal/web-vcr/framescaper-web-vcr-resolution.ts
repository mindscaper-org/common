/* SPDX-License-Identifier: AGPL-3.0-only */

import type { WebVcrResolution, WebVcrSnapshot } from '../../../../web-vcr-domain.ts';
import type { WebVcrDispatchResult } from '../../framescaper-web-vcr-controller-types.ts';

interface WebVcrResolutionChange {
	readonly resolution: WebVcrResolution;
	readonly previous: WebVcrResolution;
	isCurrent(): boolean;
	currentResolution(): WebVcrResolution | undefined;
	releasePreview(): Promise<void>;
	change(resolution: WebVcrResolution): PromiseLike<Readonly<WebVcrDispatchResult>>;
	accept(snapshot: Readonly<WebVcrSnapshot>): void;
	retire(snapshot: Readonly<WebVcrSnapshot>): Promise<void>;
	restorePreview(): Promise<void>;
	warn(error: unknown): void;
}

export async function changeFramescaperWebVcrResolution(options: WebVcrResolutionChange): Promise<void> {
	const { previous, resolution, isCurrent, restorePreview } = options;
	async function apply(value: WebVcrResolution): Promise<void> {
		const result = await options.change(value);
		if (result.kind !== 'snapshot') throw new Error('Web VCR command did not return a snapshot.');
		if (isCurrent()) options.accept(result.snapshot);
		else await options.retire(result.snapshot);
	}
	try {
		await options.releasePreview();
		if (!isCurrent()) return;
		await apply(resolution);
		if (isCurrent()) await restorePreview();
	} catch (error) {
		if (isCurrent()) {
			try {
				if (options.currentResolution() !== previous) await apply(previous);
				if (isCurrent()) await restorePreview();
			} catch (rollbackError) { options.warn(rollbackError); }
		}
		throw error;
	}
}
