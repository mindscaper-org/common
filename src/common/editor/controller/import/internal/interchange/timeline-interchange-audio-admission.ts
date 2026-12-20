/* SPDX-License-Identifier: AGPL-3.0-only */

import { AUDIO_EDITOR_PCM_CHUNK_FRAMES } from '../../../../pcm-chunks.js';
import { MAX_WEB_AUDIO_CHANNELS } from '../../../../terminal-channel-widths.ts';
import { secondsToSampleFrame, type Rational } from '../../../../timeline-time.ts';
import { inspectWavBlobPcm } from '../../../../wav-import.js';
import { createWavBlobPcmChunkReader } from '../../../../wav-pcm-chunk-reader.ts';

export function projectInterchangeAudioChannels(indices: readonly number[], sourceWidth: number) {
	if (indices.some(channel => !Number.isInteger(channel) || channel < 0 || channel >= sourceWidth)) return null;
	return (channels: readonly Float32Array[]) => indices.map(channel => channels[channel]!);
}

export async function inspectTimelineInterchangePcm(blob: Blob, signal: AbortSignal) {
	const signature = String.fromCharCode(...new Uint8Array(await blob.slice(0, 4).arrayBuffer()));
	if (!['RIFF', 'RF64', 'BW64'].includes(signature)) return null;
	try { return await inspectWavBlobPcm(blob, { signal }); }
	catch (error) { if (signal.aborted) throw error; return null; }
}

interface TimelinePcmAliasOptions {
	readonly firstCut: Rational;
	readonly lastCut: Rational;
	readonly channelIndices: readonly number[] | undefined;
	readonly chunkFrames: number;
	readonly signal: AbortSignal;
	readonly assertCurrent: () => void;
}

/** Prove that the complete authored alias contains the existing shorter PCM view before staging either file. */
export async function hasCompleteMatchingPcmAlias(exact: File, alternate: File, options: TimelinePcmAliasOptions): Promise<boolean> {
	const { firstCut, lastCut, channelIndices, signal, assertCurrent } = options;
	try {
		const shorter = await inspectTimelineInterchangePcm(exact, signal);
		assertCurrent();
		if (!shorter || secondsToSampleFrame(firstCut, shorter.sampleRate) >= shorter.frameCount) return false;
		const requiredFrames = secondsToSampleFrame(lastCut, shorter.sampleRate);
		if (requiredFrames <= shorter.frameCount || (channelIndices?.length ?? shorter.channelCount) > MAX_WEB_AUDIO_CHANNELS) return false;
		const select = channelIndices ? projectInterchangeAudioChannels(channelIndices, shorter.channelCount) : null;
		if (channelIndices && !select) return false;
		const longer = await inspectTimelineInterchangePcm(alternate, signal);
		assertCurrent();
		if (!longer || longer.sampleRate !== shorter.sampleRate || longer.channelCount !== shorter.channelCount || longer.frameCount < requiredFrames) return false;
		const chunkFrames = Math.min(options.chunkFrames, AUDIO_EDITOR_PCM_CHUNK_FRAMES);
		const prefix = createWavBlobPcmChunkReader(exact, { descriptor: shorter, chunkFrames });
		const complete = createWavBlobPcmChunkReader(alternate, { descriptor: longer, chunkFrames });
		for (let index = 0; index < prefix.chunkCount; index++) {
			const before = await prefix.readChunk(index, { signal });
			assertCurrent();
			const after = await complete.readChunk(index, { signal });
			assertCurrent();
			const oldChannels = select ? select(before.channels) : before.channels;
			const newChannels = select ? select(after.channels) : after.channels;
			for (const [channel, original] of oldChannels.entries()) {
				const candidate = newChannels[channel]!;
				for (let frame = 0; frame < original.length; frame++) if (!Object.is(original[frame], candidate[frame])) return false;
			}
		}
		return true;
	} catch (error) {
		if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
		assertCurrent();
		return false;
	}
}
