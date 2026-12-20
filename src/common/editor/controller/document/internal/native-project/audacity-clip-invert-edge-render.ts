/* SPDX-License-Identifier: AGPL-3.0-only */

import type { AudacityClipInvertFadeRenderer } from '../../../../aup4-clip-invert-projection.ts';
import { scheduleClipGain } from '../../../../engine/clip-gain.ts';
import { createClipGainChain } from '../../../../engine/clip-scheduler-chunk-sources.ts';

/** Render the fade nodes on two native-clock windows of the exact source sent to the writer. */
export const renderAudacityClipInvertFadeEdges: AudacityClipInvertFadeRenderer = async (request, source, signal) => {
	const { clipId, sourceStartFrame, durationFrames, sampleRate, channelCount, fadeInFrames, fadeOutFrames } = request;
	if (request.sourceId !== source.sourceId || sampleRate !== source.sampleRate || channelCount !== source.channels.length
		|| source.channels.some(channel => channel.length < sourceStartFrame + durationFrames)) return;
	const clip = { durationFrames, fadeInFrames, fadeOutFrames, fadeInShape: 1, fadeOutShape: 1 };
	try {
		const incoming = await render(0, fadeInFrames);
		const outgoing = await render(durationFrames - fadeOutFrames, durationFrames);
		return { clipId, incoming, outgoing };
	} catch {
		signal?.throwIfAborted();
		return undefined;
	}

	async function render(start: number, end: number): Promise<readonly Float32Array[]> {
		signal?.throwIfAborted();
		const context = new OfflineAudioContext({ numberOfChannels: channelCount, length: end - start, sampleRate });
		const buffer = context.createBuffer(channelCount, end - start, sampleRate);
		for (const [channelIndex, channel] of source.channels.entries()) {
			buffer.getChannelData(channelIndex).set(channel.subarray(sourceStartFrame + start, sourceStartFrame + end));
		}
		const input = context.createBufferSource();
		input.buffer = buffer;
		const gains = createClipGainChain(context, context.destination, []);
		input.connect(gains.input);
		scheduleClipGain(gains.fadeInGain.gain, gains.fadeOutGain.gain, gains.clipGain.gain,
			clip, start, end, durationFrames, 0, sampleRate);
		input.start();
		const rendered = await context.startRendering();
		signal?.throwIfAborted();
		return Array.from({ length: channelCount }, (_, index) => rendered.getChannelData(index));
	}
};
