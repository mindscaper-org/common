/* SPDX-License-Identifier: AGPL-3.0-only */

import { inspectWavBlobPcm } from '../../../../wav-import.js';
import { createWavBlobPcmChunkReader } from '../../../../wav-pcm-chunk-reader.ts';
import { dawprojectImportedAudioMimeType } from '../../../../dawproject-import-project.ts';
import { secondsToSampleFrame, type Rational } from '../../../../timeline-time.ts';
import { stageDawprojectCompressedSource } from '../dawproject/dawproject-import-compressed.ts';
import type { NativeProjectServiceRuntime, NativeProjectDocument, NativeProjectAudioSource } from '../../../document/native-project-types.ts';
import type { SesxServiceHelpers } from '../sesx/sesx-service.ts';
import type { TimelineInterchangeMedia } from '../../../../timeline-interchange-types.ts';
import type { TimelineInterchangeFinalizer } from './timeline-interchange-video.ts';
import type { PreparedStreamedAudioImport } from '../../../../browser-streamed-audio-import.ts';

type TimelineInterchangeMediaStageResult =
	| { readonly kind: 'source'; readonly source: Readonly<Record<string, unknown>> }
	| { readonly kind: 'channel-mismatch'; readonly availableChannelCount: number }
	| { readonly kind: 'audio-ends-before-cuts' }
	| null;

/** Decode one source at a time and publish only after the entire project is ready. */
export async function stageTimelineInterchangeMedia(runtime: NativeProjectServiceRuntime, helpers: SesxServiceHelpers,
	operation: ReturnType<SesxServiceHelpers['beginProjectTask']>, reference: TimelineInterchangeMedia, blob: Blob, stagedIds: string[],
	finalizers: TimelineInterchangeFinalizer[] = [], firstAudioCut?: Rational,
): Promise<TimelineInterchangeMediaStageResult> {
	const signal = operation.task.signal;
	const assertCurrent = () => helpers.assertOwnership(operation.task, operation.projectToken);
	signal.throwIfAborted();
	if (blob.size === 0) return null;
	const id = runtime.createStableId('source');
	if (reference.kind === 'video') {
		const { stageTimelineInterchangeVideo } = await import('./timeline-interchange-video.ts');
		const source = await stageTimelineInterchangeVideo({ store: runtime.store, reference, blob, sourceId: id,
			sampleRate: Number(runtime.getProject()?.sampleRate ?? 48000), signal, assertCurrent,
			preflightStorage: async (bytes, purpose) => { await runtime.preflightStorage(bytes, purpose); }, stagedIds, finalizers });
		return source ? { kind: 'source', source } : null;
	}
	let prepared: PreparedStreamedAudioImport | null = null;
	try {
		const wav = await inspectPcmWav(blob, signal);
		if (!wav) {
			if (!runtime.prepareDawprojectAudio) return null;
			try { prepared = await runtime.prepareDawprojectAudio(blob, reference.name, signal); }
			catch (error) {
				if (error instanceof RangeError || signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
				assertCurrent(); return null;
			}
		}
		assertCurrent();
		const info = wav ?? prepared!.descriptor;
		const selected = reference.channelIndices;
		if (selected?.some(channel => !Number.isInteger(channel) || channel < 0 || channel >= info.channelCount)) {
			return { kind: 'channel-mismatch', availableChannelCount: info.channelCount };
		}
		if (firstAudioCut && secondsToSampleFrame(firstAudioCut, info.sampleRate) >= info.frameCount) {
			return { kind: 'audio-ends-before-cuts' };
		}
		const select = (channels: readonly Float32Array[]) => selected ? selected.map(channel => channels[channel]!) : channels;
		const channelCount = selected?.length ?? info.channelCount;
		const bytes = info.frameCount * channelCount * Float32Array.BYTES_PER_ELEMENT;
		if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new RangeError('Interchange audio has an invalid decoded size.');
		await runtime.preflightStorage(bytes, 'import');
		assertCurrent();
		const source: NativeProjectAudioSource = { kind: 'audio', id, storageKey: id, name: reference.name,
			mimeType: dawprojectImportedAudioMimeType(reference.name), sampleRate: info.sampleRate,
			frameCount: info.frameCount, channelCount };
		const chunkFrames = Math.min(runtime.sourceChunkFrames, 262_144);
		if (wav) {
			const reader = createWavBlobPcmChunkReader(blob, { descriptor: wav, chunkFrames });
			const staging: NativeProjectDocument = { id: `staging-${id}`, title: 'Interchange staging', schemaVersion: 17, sources: [source], clips: [] };
			await helpers.persistSourceChunks(staging, id, (async function* () {
				for (let index = 0; index < reader.chunkCount; index++) {
					assertCurrent(); yield select((await reader.readChunk(index, { signal })).channels);
				}
			})(), stagedIds, operation);
		} else if (!await stageDawprojectCompressedSource(runtime.store, { ...prepared!, stream: options => prepared!.stream({ ...options, onChunk: channels => options.onChunk([...select(channels)]) }) }, source, chunkFrames, signal, assertCurrent, stagedIds, 'timeline interchange')) return null;
		assertCurrent();
		return { kind: 'source', source: source as unknown as Readonly<Record<string, unknown>> };
	} finally { prepared?.dispose(); }
}

async function inspectPcmWav(blob: Blob, signal: AbortSignal) {
	const signature = String.fromCharCode(...new Uint8Array(await blob.slice(0, 4).arrayBuffer()));
	if (!['RIFF', 'RF64', 'BW64'].includes(signature)) return null;
	try { return await inspectWavBlobPcm(blob, { signal }); }
	catch (error) { if (signal.aborted) throw error; return null; }
}
