/* SPDX-License-Identifier: AGPL-3.0-only */

import type { SequenceRationalRate } from './sequence-timecode.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

type InterchangeSourceExtent = Readonly<{ frameCount: number; rate: SequenceRationalRate }> & (
	Readonly<{ kind: 'video' }> | Readonly<{ kind: 'audio'; channelCount: number }>
);

/** Describe the available media on its own CFR picture or PCM sample grid. */
export function interchangeSourceExtent(source: Readonly<Record<string, unknown>> | undefined): InterchangeSourceExtent | null {
	if (source?.kind === 'audio') {
		const frameCount = Number(source.frameCount), sampleRate = Number(source.sampleRate), channelCount = Number(source.channelCount);
		if (!isSafeIntegerInRange(frameCount, 1) || !isSafeIntegerInRange(sampleRate, 1)
			|| !isSafeIntegerInRange(channelCount, 1)) return null;
		return { kind: 'audio', frameCount, rate: { num: sampleRate, den: 1 }, channelCount };
	}
	if (source?.kind !== 'video') return null;
	const timing = source.timingDecision as Readonly<Record<string, unknown>> | undefined;
	if (timing?.mode === 'exact') return null;
	const rate = source.frameRate as Readonly<Record<string, unknown>> | undefined;
	const num = Number(rate?.num), den = Number(rate?.den), frameCount = Number(source.sourceFrameCount);
	if (!isSafeIntegerInRange(num, 1) || !isSafeIntegerInRange(den, 1)
		|| !isSafeIntegerInRange(frameCount, 1)) return null;
	return { kind: 'video', frameCount, rate: { num, den } };
}
