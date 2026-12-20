/* SPDX-License-Identifier: AGPL-3.0-only */

import type { NativeProjectServiceRuntime } from '../../../document/native-project-types.ts';
import { sesxRequiredSourceClips, type SesxAudioReference, type SesxDocument } from '../../../../sesx-import.ts';
import type { SesxDecodedMediaInfo } from '../../../../sesx-import-project.ts';
import type { SourceProvenanceV1 } from '../../../../source-provenance.ts';
import type { PreparedStreamedAudioImport } from '../../../../browser-streamed-audio-import.ts';
import { dawprojectImportedAudioMimeType } from '../../../../dawproject-import-project.ts';
import { resolveSesxChannelMap, sesxChannelSelectionKey, type SesxChannelMap, type SesxChannelSelection } from '../../../../sesx-channel-map.ts';
import { AUDIO_EDITOR_PCM_CHUNK_FRAMES } from '../../../../pcm-chunks.js';
import { inspectWavBlobPcm } from '../../../../wav-import.js';
import { createWavBlobPcmChunkReader, type WavPcmDescriptor } from '../../../../wav-pcm-chunk-reader.ts';
import { stageSesxChannelSources } from './sesx-channel-staging.ts';

export interface SesxStagedMediaCoverage {
	readonly frameCount: number;
	readonly selectorsComplete: boolean;
}

/** Stage decoded audio from either a bounded desktop read or an explicitly selected browser File. */
export function createSesxMediaStaging(
	runtime: NativeProjectServiceRuntime,
	document: SesxDocument,
	persistedSourceIds: string[],
	signal: AbortSignal,
	assertReady: () => void,
) {
	const media = new Map<string, SesxDecodedMediaInfo | null>();
	const stagedChannelSources = new Map<string, ReadonlyMap<string, string>>();
	const sourceProvenance = new Map<string, SourceProvenanceV1>();
	const mapsByFile = requestedChannelMaps(document);
	const requiredClips = sesxRequiredSourceClips(document);

	async function consume(reference: SesxAudioReference, blob: Blob): Promise<SesxStagedMediaCoverage> {
		const requested = mapsByFile.get(reference.id) ?? [];
		const sourceEnd = requiredClips.get(reference.id)?.sourceOutFrame ?? 0;
		const previous = stagedChannelSources.has(reference.id) ? media.get(reference.id) : null;
		const previousCoverage = previous
			? { frameCount: previous.frameCount, selectorsComplete: requested.every(map => resolveSesxChannelMap(map, previous.channelCount) !== null) }
			: { frameCount: 0, selectorsComplete: false };
		const undecodable = () => {
			if (!media.has(reference.id)) media.set(reference.id, null);
			return previousCoverage;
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
			const resolved = requested.map(map => resolveSesxChannelMap(map, info.channelCount));
			const selections = new Map<string, SesxChannelSelection>();
			for (const selection of resolved) if (selection) selections.set(sesxChannelSelectionKey(selection), selection);
			if (info.sampleRate !== document.sampleRate || !Number.isSafeInteger(info.frameCount) || info.frameCount <= 0
				|| !Number.isSafeInteger(info.channelCount) || info.channelCount < 1 || !selections.size) {
				if (!previous) media.set(reference.id, info);
				return previousCoverage;
			}
			if (previous && !improvesCandidate(requested, resolved, previous, info.frameCount, sourceEnd)) return previousCoverage;
			const outputChannels = [...selections.values()].reduce((total, selection) => total + selection.length, 0);
			const sourceBytes = info.frameCount * outputChannels * Float32Array.BYTES_PER_ELEMENT;
			if (!Number.isSafeInteger(sourceBytes)) throw new RangeError(`SESX media ${reference.name} is too large.`);
			await runtime.preflightStorage(sourceBytes, 'import');
			assertReady();

			const variants = [...selections.values()].map(selection => ({ id: runtime.createStableId('source'), selection }));
			const chunkFrames = Math.min(runtime.sourceChunkFrames, AUDIO_EDITOR_PCM_CHUNK_FRAMES);
			const mimeType = dawprojectImportedAudioMimeType(reference.name);
			const staged = await stageSesxChannelSources({ store: runtime.store, variants, name: reference.name, mimeType,
				input: info, chunkFrames, signal, assertCurrent: assertReady, persistedSourceIds, compressed: !wav,
				async decode(receive) {
					if (wav) {
						const reader = createWavBlobPcmChunkReader(blob, { descriptor: wav, chunkFrames });
						for (let index = 0; index < reader.chunkCount; index += 1) {
							assertReady();
							await receive((await reader.readChunk(index, { signal })).channels);
						}
					} else {
						await prepared!.stream({ chunkFrames, signal, assertCurrent: assertReady, onChunk: receive });
					}
				},
			});
			if (!staged) return undecodable();
			const { prepareSessionMediaProvenance } = await import('../imported-source-provenance.ts');
			const provenance = await prepareSessionMediaProvenance(blob, { originalFileName: reference.name, mimeType,
				createContributionId: () => runtime.createStableId('contribution'), signal });
			assertReady();
			sourceProvenance.set(reference.id, provenance);
			media.set(reference.id, info);
			stagedChannelSources.set(reference.id, new Map(variants.map(({ id, selection }) => [sesxChannelSelectionKey(selection), id])));
			return { frameCount: info.frameCount, selectorsComplete: resolved.every(selection => selection !== null) };
		} finally { prepared?.dispose(); }
	}
	return { consume, media, stagedChannelSources, sourceProvenance };
}

function requestedChannelMaps(document: SesxDocument): ReadonlyMap<string, readonly SesxChannelMap[]> {
	const byFile = new Map<string, Map<string, SesxChannelMap>>();
	for (const track of document.tracks) for (const clip of track.clips) {
		if (clip.offline || clip.channelMap === 'invalid') continue;
		const maps = byFile.get(clip.fileId) ?? new Map<string, SesxChannelMap>();
		maps.set(clip.channelMap ? sesxChannelSelectionKey(clip.channelMap) : 'native', clip.channelMap);
		byFile.set(clip.fileId, maps);
	}
	return new Map([...byFile].map(([fileId, maps]) => [fileId, [...maps.values()]]));
}

function improvesCandidate(
	maps: readonly SesxChannelMap[], resolved: readonly (SesxChannelSelection | null)[],
	previous: SesxDecodedMediaInfo, frameCount: number, sourceEnd: number,
): boolean {
	if (Math.min(frameCount, sourceEnd) < Math.min(previous.frameCount, sourceEnd)) return false;
	let gained = false;
	for (const [index, map] of maps.entries()) {
		const before = resolveSesxChannelMap(map, previous.channelCount);
		const after = resolved[index];
		if (before && !after) return false;
		if (!before && after) gained = true;
	}
	return gained || frameCount > previous.frameCount;
}

async function inspectPcmWav(blob: Blob, signal: AbortSignal): Promise<WavPcmDescriptor | null> {
	const signature = String.fromCharCode(...new Uint8Array(await blob.slice(0, 4).arrayBuffer()));
	if (!['RIFF', 'RF64', 'BW64'].includes(signature)) return null;
	try { return await inspectWavBlobPcm(blob, { signal }) as WavPcmDescriptor; }
	catch (error) { if (signal.aborted) throw error; return null; }
}
