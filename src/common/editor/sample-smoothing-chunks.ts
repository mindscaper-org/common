/* SPDX-License-Identifier: AGPL-3.0-only */

import { readSampleEditChunks } from './sample-edit-chunk-reader.ts';
import type { SampleEditSource, SampleEditStore, SampleEditStoredChunk, SampleReplacementChunk, SampleSmoothingSegment } from './sample-edit-types.ts';
import { clamp as clampNumber } from '../foundation/number-clamp.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

/** Yield each touched chunk once, even when wrapped selection pieces share it. */
export function* smoothingChunkIndices(
	segments: readonly SampleSmoothingSegment[], source: SampleEditSource, radius = 0,
): Generator<number> {
	let next = 0;
	for (const { startFrame, endFrame } of segments) {
		const start = Math.floor(Math.max(0, startFrame - radius) / source.chunkFrames);
		const end = Math.ceil(Math.min(source.frameCount, endFrame + radius) / source.chunkFrames);
		for (next = Math.max(start, next); next < end; next += 1) yield next;
	}
}

export async function* smoothSampleReplacementChunks(
	store: SampleEditStore, source: SampleEditSource, segments: readonly SampleSmoothingSegment[],
	channel: number | null, radius: number, signal: AbortSignal | null,
): AsyncGenerator<SampleReplacementChunk> {
	const { chunkFrames, frameCount, channelCount } = source;
	const originals = new Map<number, readonly Float32Array[]>();
	const sourceChunks = readSampleEditChunks(store, source, smoothingChunkIndices(segments, source, radius), signal);
	let observedIndex = -1;
	let firstSegment = 0;
	let nextYield = performance.now() + 8;
	try {
		for (const index of smoothingChunkIndices(segments, source)) {
			const start = index * chunkFrames;
			const end = Math.min(start + chunkFrames, frameCount);
			while (segments[firstSegment]!.endFrame <= start) firstSegment += 1;
			let afterLast = firstSegment + 1;
			while (afterLast < segments.length && segments[afterLast]!.startFrame < end) afterLast += 1;
			const firstRead = Math.floor(Math.max(0, Math.max(start, segments[firstSegment]!.startFrame) - radius) / chunkFrames);
			const lastRead = Math.floor((Math.min(frameCount, Math.min(end, segments[afterLast - 1]!.endFrame) + radius) - 1) / chunkFrames);
			for (const key of originals.keys()) if (key < firstRead) originals.delete(key);
			while (observedIndex < lastRead) {
				const item = await sourceChunks.next();
				if (item.done) throw missingSourceRange();
				observedIndex = item.value.index;
				if (observedIndex >= firstRead) originals.set(observedIndex, validateStoredSampleEditChunk(item.value.chunk, source, observedIndex));
			}
			const original = originals.get(index);
			if (!original) throw missingSourceRange();
			const channels = original.map(samples => samples.slice());
			for (let channelIndex = channel ?? 0; channelIndex < (channel === null ? channelCount : channel + 1); channelIndex += 1) {
				const input = original[channelIndex]!;
				const output = channels[channelIndex]!;
				const readFrame = (frame: number): number | undefined => {
					const local = frame - start;
					if (local >= 0 && local < input.length) return input[local];
					const owner = Math.floor(frame / chunkFrames);
					return originals.get(owner)?.[channelIndex]?.[frame - owner * chunkFrames];
				};
				for (let segmentIndex = firstSegment; segmentIndex < afterLast; segmentIndex += 1) {
					const segment = segments[segmentIndex]!;
					const from = Math.max(start, segment.startFrame);
					const to = Math.min(end, segment.endFrame);
					for (let frame = from; frame < to; frame += 1) {
						output[frame - start] = triangle(readFrame, frame, frameCount, radius);
						if (frame % 2_048 === 0 && performance.now() >= nextYield) {
							await new Promise<void>(resolve => setTimeout(resolve, 0));
							signal?.throwIfAborted();
							nextYield = performance.now() + 8;
						}
					}
				}
			}
			signal?.throwIfAborted();
			yield { index, channels };
		}
	} finally { await sourceChunks.return(undefined); }
}

/** Kernels always read original PCM, including at the edges of a replacement chunk. */
function triangle(readFrame: (frame: number) => number | undefined, frame: number, sourceFrames: number, radius: number): number {
	let sum = 0;
	let weights = 0;
	const first = Math.max(-radius, -frame);
	const last = Math.min(radius, sourceFrames - frame - 1);
	for (let offset = first; offset <= last; offset += 1) {
		const value = readFrame(frame + offset);
		if (value === undefined) throw missingSourceRange();
		const weight = radius + 1 - Math.abs(offset);
		sum += value * weight;
		weights += weight;
	}
	const clamped = clampNumber(sum / weights, -1, 1);
	if (!Number.isFinite(clamped)) throw new RangeError('The smoothed sample must be finite.');
	return clamped;
}

function missingSourceRange(): Error {
	return new Error('The stored source does not cover the requested sample range.');
}

export function validateStoredSampleEditChunk(chunk: SampleEditStoredChunk, source: SampleEditSource, expectedIndex: number) {
	if (Number(chunk?.index) !== expectedIndex) throw new Error('Stored source chunks must be contiguous and ordered.');
	if (!Array.isArray(chunk.channels) || chunk.channels.length !== source.channelCount) {
		throw new Error('A stored source chunk has the wrong channel count.');
	}
	const frameOffset = expectedIndex * source.chunkFrames;
	const { frames, channels } = chunk;
	if (!isSafeIntegerInRange(frames, 1) || frames > source.chunkFrames) throw new Error('A stored source chunk has an invalid frame count.');
	if (channels.some(channel => !(channel instanceof Float32Array))) throw new Error('Stored source chunks must contain Float32 PCM.');
	if (channels.some(channel => channel.length !== frames)) throw new Error('Stored source channel lengths do not match.');
	if (expectedIndex < Math.ceil(source.frameCount / source.chunkFrames) - 1 && frames !== source.chunkFrames) {
		throw new Error('Only the final immutable source chunk may be short.');
	}
	if (frameOffset + frames > source.frameCount) throw new Error('Stored source chunks exceed the declared frame count.');
	return channels.slice();
}
