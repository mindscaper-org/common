/* SPDX-License-Identifier: AGPL-3.0-only */

import type { SequenceRationalRate } from './sequence-timecode.ts';

/** Describe the available CFR media on its own frame grid. */
export function interchangeSourceExtent(source: Readonly<Record<string, unknown>> | undefined):
	Readonly<{ frameCount: number; rate: SequenceRationalRate }> | null {
	if (source?.kind !== 'video') return null;
	const timing = source.timingDecision as Readonly<Record<string, unknown>> | undefined;
	if (timing?.mode === 'exact') return null;
	const rate = source.frameRate as Readonly<Record<string, unknown>> | undefined;
	const num = Number(rate?.num), den = Number(rate?.den), frameCount = Number(source.sourceFrameCount);
	if (!Number.isSafeInteger(num) || num <= 0 || !Number.isSafeInteger(den) || den <= 0
		|| !Number.isSafeInteger(frameCount) || frameCount <= 0) return null;
	return { frameCount, rate: { num, den } };
}
