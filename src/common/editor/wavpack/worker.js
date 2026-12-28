/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	PCM_ENCODING_WAVPACK_F32_V1, PcmStorageCorruptionError, crc32, exactArrayBuffer,
	normalizePcmSampleRate, pcmPayloadByteLength, pcmRawByteLength, validatePcmCrc32,
} from './pcm.js';
import { decodePcmWithWavPack, encodePcmAdaptively } from './operations.js';
import { createWavPackRuntimeCache, WavPackRuntimeError } from './runtime.js';
import { serializeWorkerError } from '../worker-error-transport.ts';

const WAVPACK_ERROR_FIELDS = ['code'];
const DAMAGED_STREAM = new Set(['WAVPACK_INVALID_STREAM', 'WAVPACK_GEOMETRY_MISMATCH', 'WAVPACK_CHECKSUM_FAILED']);
const INTERRUPTED_RUNTIME = new Set(['WAVPACK_FETCH_FAILED', 'WAVPACK_ABORT', 'WAVPACK_EXIT']);

const runtimeCache = createWavPackRuntimeCache();
let work = Promise.resolve();

self.addEventListener('message', (event) => {
	const message = event.data;
	if (!message || typeof message !== 'object' || typeof message.id !== 'string') return;
	work = work.then(() => processMessage(message)).catch(() => {});
});

async function processMessage(message) {
	try {
		if (message.type === 'encode') await encode(message);
		else if (message.type === 'decode') await decode(message);
		else if (message.type === 'checksum') checksum(message);
	} catch (error) {
		self.postMessage({
			type: 'error',
			id: message.id,
			error: serializeWorkerError(error, WAVPACK_ERROR_FIELDS),
			disposition: errorDisposition(error),
		});
	}
}

function errorDisposition(error) {
	if (error instanceof PcmStorageCorruptionError) return 'damage';
	if (!(error instanceof WavPackRuntimeError)) return 'backend';
	if (DAMAGED_STREAM.has(error.code)) return 'damage';
	if (INTERRUPTED_RUNTIME.has(error.code)) return 'retryable';
	const status = Number(error.status);
	return error.code === 'WAVPACK_LOAD_FAILED' && (status === 408 || status === 429 || (status >= 500 && status < 600))
		? 'retryable' : 'backend';
}

function checksum(message) {
	if (pcmPayloadByteLength(message.payload) !== pcmRawByteLength(message.frames, message.channelCount)) {
		throw new RangeError('Raw PCM payload does not match its declared geometry.');
	}
	normalizePcmSampleRate(message.sampleRate);
	if (message.pcmCrc32 !== undefined) validatePcmCrc32(message.pcmCrc32);
	const pcmCrc32 = crc32(message.payload);
	if (message.pcmCrc32 !== undefined && pcmCrc32 !== message.pcmCrc32) {
		throw new PcmStorageCorruptionError('Raw persisted PCM failed its CRC-32.', 'PCM_CRC_MISMATCH');
	}
	postCodecResult(message.id, { payload: exactArrayBuffer(message.payload), pcmCrc32 });
}

async function encode(message) {
	const result = await runtimeCache.use(message.wasmUrl || undefined, (runtime) => (
		encodePcmAdaptively(message.payload, {
			frames: message.frames,
			channelCount: message.channelCount,
			sampleRate: message.sampleRate,
			requireWavPack: message.requireWavPack === true,
			runtime,
		})
	));
	postCodecResult(message.id, result);
}

async function decode(message) {
	if (message.encoding !== PCM_ENCODING_WAVPACK_F32_V1) {
		throw new TypeError('WavPack worker can only decode wavpack-f32-v1 payloads.');
	}
	const raw = await runtimeCache.use(message.wasmUrl || undefined, (runtime) => (
		decodePcmWithWavPack(message.payload, {
			frames: message.frames,
			channelCount: message.channelCount,
			sampleRate: message.sampleRate,
			pcmCrc32: message.pcmCrc32,
			runtime,
		})
	));
	self.postMessage({
		type: 'result',
		id: message.id,
		result: { payload: raw },
	}, [raw]);
}

function postCodecResult(id, result) {
	self.postMessage({
		type: 'result',
		id,
		result,
	}, [result.payload]);
}
