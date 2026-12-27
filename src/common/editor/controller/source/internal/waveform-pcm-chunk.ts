/* SPDX-License-Identifier: AGPL-3.0-only */

export function requireWaveformPcmChunkLength(
	channels: readonly Float32Array[],
	channelCount: number,
	window: 'PCM' | 'peak',
): number {
	const length = channels[0]?.length ?? 0;
	if (channels.length !== channelCount
		|| channels.some(channel => !(channel instanceof Float32Array) || channel.length !== length)) {
		throw new Error(`The waveform ${window} window received invalid PCM channels.`);
	}
	return length;
}
