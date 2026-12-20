/* SPDX-License-Identifier: AGPL-3.0-only */

import { awaitScapeOperation, throwIfScapeAborted } from '../scape/abort.ts';
import { verifyScapeAssetBytes } from '../scape/asset-bytes.ts';
import type { ScapeArchiveEntry, ScapeAssetDescriptor } from '../scape/archive-envelope.ts';
import type { ScapeExpandedByteBudget } from '../scape/expanded-byte-budget.ts';
import { safeScapeEntryId } from './scape-archive-media.ts';
import { isUnboundInterchangeAudioSource, type UnboundInterchangeAudioSource } from './audio-media-kind.ts';

export const SCAPE_OFFLINE_AUDIO_ENCODING = 'offline-audio-reference-v1';

const MIME_TYPE = 'application/vnd.soundscaper.offline-audio-reference+json';
const MAXIMUM_DESCRIPTOR_BYTES = 4096;
const encoder = new TextEncoder();

export function scapeOfflineAudioAsset(source: UnboundInterchangeAudioSource) {
	const { id: sourceId, frameCount, sampleRate, channelCount } = source;
	const body = encoder.encode(JSON.stringify({ sourceId, frameCount, sampleRate, channelCount }));
	if (body.byteLength > MAXIMUM_DESCRIPTOR_BYTES) throw new RangeError('The Scape offline audio reference is too large.');
	return {
		entry: `references/${safeScapeEntryId(sourceId)}.offline.json`,
		encoding: SCAPE_OFFLINE_AUDIO_ENCODING,
		mimeType: MIME_TYPE,
		size: body.byteLength,
		body,
	};
}

export function assertScapeOfflineAudioAsset(source: Record<string, unknown>, asset: ScapeAssetDescriptor): asserts source is Record<string, unknown> & UnboundInterchangeAudioSource {
	if (!isUnboundInterchangeAudioSource(source) || source.id !== asset.sourceId || asset.kind !== 'audio') {
		throw new Error('The Scape offline audio reference does not match an intentional offline source.');
	}
	const expected = scapeOfflineAudioAsset(source);
	if (asset.entry !== expected.entry || asset.mimeType !== expected.mimeType || asset.size !== expected.size) {
		throw new Error('The Scape offline audio reference does not match its project source.');
	}
}

export async function verifyScapeOfflineAudioAsset(
	source: Record<string, unknown>,
	asset: ScapeAssetDescriptor,
	entry: ScapeArchiveEntry | undefined,
	budget: Pick<ScapeExpandedByteBudget, 'consume'>,
	signal?: AbortSignal,
): Promise<void> {
	assertScapeOfflineAudioAsset(source, asset);
	if (!entry?.getData || asset.size !== entry.uncompressedSize) {
		throw new Error('The Scape offline audio reference body is unavailable.');
	}
	const bytes = new Uint8Array(asset.size);
	let length = 0;
	await awaitScapeOperation(entry.getData(new WritableStream<Uint8Array>({
		write(chunk) {
			throwIfScapeAborted(signal);
			if (chunk.byteLength > bytes.byteLength - length) throw new Error('The Scape offline audio reference exceeded its size.');
			budget.consume(chunk.byteLength, asset.entry);
			bytes.set(chunk, length);
			length += chunk.byteLength;
		},
	}), { signal, strictness: 'strict' }), signal);
	verifyScapeAssetBytes(bytes.subarray(0, length), asset, 'offline audio reference');
	const expected = scapeOfflineAudioAsset(source).body;
	if (!bytes.every((byte, index) => byte === expected[index])) {
		throw new Error('The Scape offline audio reference body does not match its project source.');
	}
}
