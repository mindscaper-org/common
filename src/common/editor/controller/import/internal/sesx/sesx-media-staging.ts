/* SPDX-License-Identifier: AGPL-3.0-only */

import type { NativeProjectAudioSource, NativeProjectDocument, NativeProjectServiceRuntime } from '../../../document/native-project-types.ts';
import type { SesxAudioReference } from '../../../../sesx-import.ts';
import type { SesxDecodedMediaInfo } from '../../../../sesx-import-project.ts';
import type { SourceProvenanceV1 } from '../../../../source-provenance.ts';
import type { PreparedStreamedAudioImport } from '../../../../browser-streamed-audio-import.ts';
import type { DawprojectServiceHelpers } from '../dawproject/dawproject-service.ts';
import { dawprojectImportedAudioMimeType } from '../../../../dawproject-import-project.ts';
import { AUDIO_EDITOR_PCM_CHUNK_FRAMES } from '../../../../pcm-chunks.js';
import { inspectWavBlobPcm } from '../../../../wav-import.js';
import { createWavBlobPcmChunkReader, type WavBlobPcmChunkReader, type WavPcmDescriptor } from '../../../../wav-pcm-chunk-reader.ts';
import { stageDawprojectCompressedSource } from '../dawproject/dawproject-import-compressed.ts';

type PreparationHelpers = Pick<DawprojectServiceHelpers, 'persistSourceChunks' | 'beginProjectTask'>;

/** Stage decoded audio from either a bounded desktop read or an explicitly selected browser File. */
export function createSesxMediaStaging(
	runtime: NativeProjectServiceRuntime,
	helpers: PreparationHelpers,
	operation: ReturnType<PreparationHelpers['beginProjectTask']>,
	sampleRate: number,
	persistedSourceIds: string[],
	signal: AbortSignal,
	assertReady: () => void,
) {
	const media = new Map<string, SesxDecodedMediaInfo | null>();
	const stagedSourceIds = new Map<string, string>();
	const sourceProvenance = new Map<string, SourceProvenanceV1>();
	async function consume(reference: SesxAudioReference, blob: Blob): Promise<number> {
		const previousFrames = stagedSourceIds.has(reference.id) ? media.get(reference.id)?.frameCount ?? 0 : 0;
		const undecodable = () => {
			if (!media.has(reference.id)) media.set(reference.id, null);
			return previousFrames;
		};
		if (!blob.size) return undecodable();
		const wav = await inspectPcmWav(blob, signal);
		let prepared: PreparedStreamedAudioImport | null = null;
		try {
			if (!wav && runtime.prepareDawprojectAudio) {
				try { prepared = await runtime.prepareDawprojectAudio(blob, reference.name, signal); }
				catch (error) {
					if (error instanceof RangeError || (error instanceof Error && error.name === 'AbortError')) throw error;
					assertReady();
				}
			}
			assertReady();
			const info = wav ?? prepared?.descriptor;
			if (!info) return undecodable();
			if ((info.channelCount !== 1 && info.channelCount !== 2) || info.sampleRate !== sampleRate
				|| !Number.isSafeInteger(info.frameCount) || info.frameCount <= 0) {
				if (!previousFrames) media.set(reference.id, info);
				return previousFrames;
			}
			if (previousFrames >= info.frameCount) return previousFrames;
			const sourceBytes = info.frameCount * info.channelCount * Float32Array.BYTES_PER_ELEMENT;
			if (!Number.isSafeInteger(sourceBytes)) throw new RangeError(`SESX media ${reference.name} is too large.`);
			await runtime.preflightStorage(sourceBytes, 'import');
			assertReady();
			const sourceId = runtime.createStableId('source');
			const staged = stagedProjectSource(sourceId, reference.name, info);
			const chunkFrames = Math.min(runtime.sourceChunkFrames, AUDIO_EDITOR_PCM_CHUNK_FRAMES);
			if (wav) {
				const reader = createWavBlobPcmChunkReader(blob, { descriptor: wav, chunkFrames });
				await helpers.persistSourceChunks(staged, sourceId, readWavChunks(reader, signal), persistedSourceIds, operation);
			} else if (prepared && !await stageDawprojectCompressedSource(runtime.store, prepared,
				staged.sources[0] as NativeProjectAudioSource, chunkFrames, signal, assertReady, persistedSourceIds, 'SESX')) {
				return undecodable();
			}
			assertReady();
			const { prepareSessionMediaProvenance } = await import('../imported-source-provenance.ts');
			const provenance = await prepareSessionMediaProvenance(blob, {
				originalFileName: reference.name, mimeType: dawprojectImportedAudioMimeType(reference.name),
				createContributionId: () => runtime.createStableId('contribution'), signal,
			});
			assertReady();
			sourceProvenance.set(reference.id, provenance);
			media.set(reference.id, info);
			stagedSourceIds.set(reference.id, sourceId);
			return info.frameCount;
		} finally { prepared?.dispose(); }
	}

	return { consume, media, stagedSourceIds, sourceProvenance };
}

async function inspectPcmWav(blob: Blob, signal: AbortSignal): Promise<WavPcmDescriptor | null> {
	const signature = String.fromCharCode(...new Uint8Array(await blob.slice(0, 4).arrayBuffer()));
	if (!['RIFF', 'RF64', 'BW64'].includes(signature)) return null;
	try { return await inspectWavBlobPcm(blob, { signal }) as WavPcmDescriptor; }
	catch (error) { if (signal.aborted) throw error; return null; }
}

function stagedProjectSource(id: string, name: string, info: SesxDecodedMediaInfo): NativeProjectDocument {
	return {
		id: `staging-${id}`, title: 'SESX staging', schemaVersion: 17,
		sources: [{ kind: 'audio', id, storageKey: id, name, mimeType: dawprojectImportedAudioMimeType(name),
			frameCount: info.frameCount, channelCount: info.channelCount, sampleRate: info.sampleRate }],
		clips: [],
	};
}

async function* readWavChunks(reader: WavBlobPcmChunkReader, signal: AbortSignal): AsyncGenerator<readonly Float32Array[]> {
	for (let index = 0; index < reader.chunkCount; index += 1) {
		signal.throwIfAborted();
		yield (await reader.readChunk(index, { signal })).channels;
	}
}
