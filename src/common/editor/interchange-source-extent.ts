/* SPDX-License-Identifier: AGPL-3.0-only */

import type { SequenceRationalRate } from './sequence-timecode.ts';

type InterchangeSourceExtent = Readonly<{ frameCount: number; rate: SequenceRationalRate }> & (
	Readonly<{ kind: 'video' }> | Readonly<{ kind: 'audio'; channelCount: number }>
);

/** Describe the available media on its own CFR picture or PCM sample grid. */
export function interchangeSourceExtent(source: Readonly<Record<string, unknown>> | undefined): InterchangeSourceExtent | null {
	if (source?.kind === 'audio') {
		const frameCount = Number(source.frameCount), sampleRate = Number(source.sampleRate), channelCount = Number(source.channelCount);
		if (!Number.isSafeInteger(frameCount) || frameCount <= 0 || !Number.isSafeInteger(sampleRate) || sampleRate <= 0
			|| !Number.isSafeInteger(channelCount) || channelCount <= 0) return null;
		return { kind: 'audio', frameCount, rate: { num: sampleRate, den: 1 }, channelCount };
	}
	if (source?.kind !== 'video') return null;
	const timing = source.timingDecision as Readonly<Record<string, unknown>> | undefined;
	if (timing?.mode === 'exact') return null;
	const rate = source.frameRate as Readonly<Record<string, unknown>> | undefined;
	const num = Number(rate?.num), den = Number(rate?.den), frameCount = Number(source.sourceFrameCount);
	if (!Number.isSafeInteger(num) || num <= 0 || !Number.isSafeInteger(den) || den <= 0
		|| !Number.isSafeInteger(frameCount) || frameCount <= 0) return null;
	return { kind: 'video', frameCount, rate: { num, den } };
}
