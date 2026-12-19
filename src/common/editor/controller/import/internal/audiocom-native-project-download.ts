/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAup4Client } from '../../../aup4-client.js';
import { AUDACITY_CLOUD_INT16, AUDACITY_CLOUD_INT24, nativeCloudDocument, type NativeCloudBlock } from '../../../audiocom-native-project-restore.ts';
import { nativeCloudHash } from '../../../audiocom-native-project.ts';
import { readApeMetadataTags, wavPackAudioBlob } from '../../../ape-metadata-reader.ts';
import { decodeDedicatedAudioFile } from '../../../browser-dedicated-audio-codec.ts';
import { AUDIOCOM_CLOUD_BLOCK_BYTES, AUDIOCOM_CLOUD_BYTES, AUDIOCOM_CLOUD_METADATA_BYTES } from '../../../audiocom-resource-ids.ts';
import { AUP4_MAX_BLOCK_SAMPLES, AUP4_SAMPLE_FORMAT_FLOAT32 } from '../../../aup4-profile-values.js';

export type NativeCloudPart = { readonly kind: 'metadata' } | { readonly kind: 'block'; readonly hash: string };
type ReadPart = (part: NativeCloudPart, maximumBytes: number) => Promise<Blob>;
type Format = 'aup3' | 'aup4';
export async function restoreAudiocomCloudProject(
	blockHashes: Iterable<string>,
	read: ReadPart, signal: AbortSignal,
): Promise<Readonly<{ bytes: Uint8Array<ArrayBuffer>; format: Format }>> {
	const metadata = new Uint8Array(await (await read({ kind: 'metadata' }, AUDIOCOM_CLOUD_METADATA_BYTES)).arrayBuffer());
	const { format } = nativeCloudDocument(metadata);
	signal.throwIfAborted();
	const projectId = `cloud-open-${crypto.randomUUID()}`;
	const archive = createAup4Client();
	try {
		await archive.call('create', { projectId, targetGeneration: format }, { signal });
		let totalBytes = metadata.byteLength;
		for (const hash of blockHashes) {
			const block = await decodeCloudBlock(await read({ kind: 'block', hash }, AUDIOCOM_CLOUD_BLOCK_BYTES), hash, signal);
			totalBytes += block.samples.byteLength;
			if (totalBytes > AUDIOCOM_CLOUD_BYTES) throw new RangeError('The restored cloud project exceeds the transfer limit.');
			await archive.call('cloud-restore-block', { projectId, block }, { signal });
		}
		const bytes = await archive.call('cloud-restore-document', { projectId, metadata }, { signal });
		if (!(bytes instanceof Uint8Array) || bytes.byteLength > AUDIOCOM_CLOUD_BYTES) throw new RangeError('The restored cloud project exceeds the transfer limit.');
		return { bytes: new Uint8Array(bytes), format };
	} finally {
		try { await archive.call('delete', { projectId }, { timeoutMs: 5000 }); }
		catch { /* The worker may already be unavailable after cancellation. */ }
		finally { archive.dispose(); }
	}
}

async function decodeCloudBlock(file: Blob, hash: string, signal: AbortSignal): Promise<NativeCloudBlock> {
	const tags = (await readApeMetadataTags(file, signal)).raw;
	if (!tags || typeof tags !== 'object') throw new Error('The cloud block is missing its WavPack tags.');
	const id = Number(Reflect.get(tags, 'BLOCK_ID'));
	const format = Number(Reflect.get(tags, 'FORMAT'));
	const bytesPerSample = format === AUDACITY_CLOUD_INT16 ? 2 : 4;
	const taggedHash = Reflect.get(tags, 'HASH');
	if (id !== Number.parseInt(hash.slice(0, 8), 16) || (taggedHash !== undefined && String(taggedHash).toUpperCase() !== hash.toUpperCase())) {
		throw new Error('The cloud block identity does not match its snapshot.');
	}
	const input = new Uint8Array(await (await wavPackAudioBlob(file, signal)).arrayBuffer());
	signal.throwIfAborted();
	const maximumOutputBytes = AUP4_MAX_BLOCK_SAMPLES * 4 * (4 / bytesPerSample);
	const decoded = await decodeDedicatedAudioFile({ format: 'wavpack', input, maximumOutputBytes });
	signal.throwIfAborted();
	if (decoded.channelCount !== 1) throw new Error('A cloud block must contain one PCM channel.');
	const pcm = new Float32Array(decoded.interleaved.buffer, decoded.interleaved.byteOffset, decoded.frameCount);
	const samples = sampleBytes(decoded.interleaved, pcm, format);
	if (await nativeCloudHash(id, samples, bytesPerSample) !== hash.toUpperCase()) {
		throw new Error('The cloud block failed its sample checksum.');
	}
	return { id, pcm, samples, format };
}

function sampleBytes(floatBytes: Uint8Array<ArrayBuffer>, pcm: Float32Array, format: number): Uint8Array<ArrayBuffer> {
	if (format === AUP4_SAMPLE_FORMAT_FLOAT32) return floatBytes;
	if (format !== AUDACITY_CLOUD_INT16 && format !== AUDACITY_CLOUD_INT24) throw new Error('Unsupported cloud PCM sample format.');
	const bytes = new Uint8Array(pcm.length * (format === AUDACITY_CLOUD_INT16 ? 2 : 4));
	const view = new DataView(bytes.buffer);
	for (const [index, value] of pcm.entries()) {
		if (format === AUDACITY_CLOUD_INT16) view.setInt16(index * 2, Math.round(value * 32768), true);
		else view.setInt32(index * 4, Math.round(value * 8388608), true);
	}
	return bytes;
}
