/* SPDX-License-Identifier: AGPL-3.0-only */

import type { PreparedStreamedAudioImport, StreamedAudioImportStreamOptions } from '../../../../browser-streamed-audio-import.ts';
import { createWavBlobPcmChunkReader } from '../../../../wav-pcm-chunk-reader.ts';
import type { createDawprojectAudioPreparer } from '../../dawproject-audio-decode.ts';
import type { createIncrementalPcmImporter } from '../incremental-wav-import-service.ts';
import type { NormalizedProjectImportOptions } from '../project-import-options.ts';
import { inspectTimelineInterchangePcm, projectInterchangeAudioChannels } from './timeline-interchange-audio-admission.ts';

export interface InterchangeOriginalChannelImport {
	readonly indices: readonly number[];
	incompatible(): RangeError;
}

export async function importInterchangeOriginalChannels(
	input: unknown, options: NormalizedProjectImportOptions, assertCurrent: () => void,
	request: InterchangeOriginalChannelImport, signal: AbortSignal,
	prepareAudio: ReturnType<typeof createDawprojectAudioPreparer>, importPcm: ReturnType<typeof createIncrementalPcmImporter>,
) {
	if (!(input instanceof Blob) || !('name' in input) || typeof input.name !== 'string' || input.size === 0) throw request.incompatible();
	const file = input;
	let prepared: PreparedStreamedAudioImport | null = null;
	const dispose = () => {
		const audio = prepared;
		prepared = null;
		audio?.dispose();
	};
	try {
		const wav = await inspectTimelineInterchangePcm(file, signal);
		assertCurrent();
		if (!wav) prepared = await prepareAudio(file, input.name, signal);
		assertCurrent();
		const info = wav ?? prepared!.descriptor;
		const projectChannels = projectInterchangeAudioChannels(request.indices, info.channelCount);
		if (!projectChannels) throw request.incompatible();
		const stream = async (target: StreamedAudioImportStreamOptions) => {
			if (wav) {
				const reader = createWavBlobPcmChunkReader(file, { descriptor: wav, chunkFrames: target.chunkFrames });
				for (let index = 0; index < reader.chunkCount; index++) {
					assertCurrent();
					await target.onChunk(projectChannels((await reader.readChunk(index, { signal })).channels));
				}
			} else {
				try { await prepared!.stream({ ...target, onChunk: channels => target.onChunk(projectChannels(channels)) }); }
				finally { dispose(); }
			}
		};
		return await importPcm(file, {
			container: info.container, sampleRate: info.sampleRate, frameCount: info.frameCount,
			channelCount: request.indices.length, mimeType: prepared?.descriptor.mimeType ?? 'audio/wav', stream,
		}, options, { warnings: [] }, {}, { assertCurrent });
	} finally { dispose(); }
}
