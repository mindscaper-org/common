/* SPDX-License-Identifier: AGPL-3.0-only */

import { inspectWavBlobPcm } from '../../../../wav-import.js';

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
