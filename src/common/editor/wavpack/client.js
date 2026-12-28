/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	PCM_ENCODING_WAVPACK_F32_V1,
	PcmStorageCorruptionError,
	exactArrayBuffer,
	normalizePcmSampleRate,
	pcmPayloadByteLength,
	pcmRawByteLength,
	maximumWavPackPayloadBytes,
	validatePcmGeometry,
	validatePcmCrc32,
} from './pcm.js';
import { WorkerRequestBroker } from '../worker-request-broker.ts';
import { WorkerProtocolError, createWorkerRequestId } from '../worker-protocol.ts';
import { markWavPackBackendFailure } from './codec-backend-error.ts';
import { createWorkerAbortError, deserializeWorkerError } from '../worker-error-transport.ts';

const WAVPACK_ERROR_FIELDS = ['code'];
let nextRequestId = 1;

/**
 * One lazy worker with strict foreground-first scheduling. Only a single
 * request is posted at a time, so migration work can never get ahead of a
 * foreground read or write already waiting in this client.
 *
 * The shared broker owns each request's deadline, abort wiring and
 * exactly-once settlement; what stays here is the part it has no opinion
 * about — the two priority lanes, and the policy that a cancelled or expired
 * request takes the worker down with it because a WavPack codec call cannot be
 * interrupted once it is running.
 */
export class WavPackCodecClient {
	constructor(options = {}) {
		this.workerFactory = options.workerFactory || defaultWorkerFactory;
		this.wasmUrl = options.wasmUrl == null ? null : String(options.wasmUrl);
		this.worker = null;
		this.foregroundQueue = [];
		this.migrationQueue = [];
		this.activeId = null;
		this.closed = false;
		this.requests = new WorkerRequestBroker({
			timeoutMs: options.timeoutMs,
			setTimeout: options.setTimeout,
			clearTimeout: options.clearTimeout,
		});
	}

	encode(payload, options = {}) {
		return this.#request('encode', payload, options);
	}

	checksum(payload, options = {}) {
		return this.#request('checksum', payload, options);
	}

	decode(payload, options = {}) {
		return this.#request('decode', payload, options);
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		this.activeId = null;
		this.foregroundQueue.length = 0;
		this.migrationQueue.length = 0;
		this.#dropWorker();
		this.requests.dispose(backendFailure(new Error('WavPack codec client is closed.'), false));
	}

	#request(type, input, options) {
		if (this.closed) return Promise.reject(backendFailure(new Error('WavPack codec client is closed.'), false));
		const signal = options.signal;
		if (signal?.aborted) return Promise.reject(signal.reason === undefined ? abortError() : signal.reason);
		const compressed = type === 'decode';
		const encoding = compressed ? options.encoding : undefined;
		if (compressed && encoding !== PCM_ENCODING_WAVPACK_F32_V1) {
			return Promise.reject(new TypeError('WavPack decode requires wavpack-f32-v1 encoding.'));
		}
		const message = normalizeRequestGeometry(input, options, compressed);
		const pcmCrc32 = type === 'encode' ? undefined : options.pcmCrc32;
		if (compressed || (type === 'checksum' && pcmCrc32 !== undefined)) validatePcmCrc32(pcmCrc32);
		const source = exactArrayBuffer(input);
		const payload = options.transferInput === true || source !== input ? source : source.slice(0);
		let cancellation;
		const createCancellationError = () => {
			const error = abortError();
			cancellation = { error, reason: signal?.reason };
			return error;
		};
		const id = createWorkerRequestId('wavpack', nextRequestId++);
		const pending = this.requests.request({
			id,
			context: { type, message: {
				...message, payload, pcmCrc32, encoding, requireWavPack: type === 'encode' && options.requireWavPack === true,
			} },
			signal,
			timeoutMs: options.timeoutMs,
			// The deadline measures worker inactivity, so it starts at dispatch
			// rather than here; a request must not expire for waiting its turn.
			armOnRequest: false,
			abortError: createCancellationError,
			onAbort: () => this.#retire(id),
			onTimeout: () => this.#retire(id),
		});
		(options.priority === 'migration' ? this.migrationQueue : this.foregroundQueue).push(id);
		this.#dispatch();
		return pending.catch((error) => {
			if (cancellation && error === cancellation.error && cancellation.reason !== undefined) throw cancellation.reason;
			throw error;
		});
	}

	#dispatch() {
		if (this.activeId || this.closed) return;
		const id = this.foregroundQueue.shift() || this.migrationQueue.shift();
		if (!id) return;
		const request = this.requests.get(id)?.context;
		if (!request) {
			this.#dispatch();
			return;
		}
		let worker;
		try {
			worker = this.#worker();
		} catch (error) {
			this.requests.reject(id, backendFailure(error, mayRetryWorkerAccess(error)));
			queueMicrotask(() => this.#dispatch());
			return;
		}
		this.activeId = id;
		this.requests.touch(id);
		try {
			worker.postMessage({
				type: request.type,
				id,
				...request.message,
				wasmUrl: this.wasmUrl,
			}, [request.message.payload]);
		} catch (error) {
			this.activeId = null;
			this.requests.reject(id, backendFailure(error, mayRetryWorkerAccess(error)));
			queueMicrotask(() => this.#dispatch());
		}
	}

	#worker() {
		if (this.worker) return this.worker;
		const worker = this.workerFactory();
		if (!worker || typeof worker.postMessage !== 'function') {
			throw new TypeError('workerFactory must return a Worker-like object.');
		}
		worker.addEventListener('message', (event) => this.#handleMessage(worker, event.data));
		worker.addEventListener('error', (event) => {
			this.#handleWorkerFailure(worker, event.error || new Error(event.message || 'WavPack worker failed.'));
		});
		worker.addEventListener('messageerror', () => {
			this.#handleWorkerFailure(worker, new Error('WavPack worker sent an unreadable message.'));
		});
		this.worker = worker;
		return worker;
	}

	#handleMessage(worker, message) {
		if (worker !== this.worker || !this.activeId) return;
		if (!message || typeof message !== 'object' || message.id !== this.activeId) return;
		const id = this.activeId;
		const request = this.requests.get(id)?.context;
		if (message.type !== 'result' && message.type !== 'error'
			|| message.type === 'result' && request?.type === 'decode' && !validDecodedPayload(message.result?.payload, request.message)) {
			this.#handleWorkerFailure(worker, new WorkerProtocolError('WavPack worker returned an invalid response.'));
			return;
		}
		this.activeId = null;
		if (message.type === 'result') this.requests.resolve(id, message.result);
		else this.requests.reject(id, deserializeError(message.error, message.disposition));
		this.#dispatch();
	}

	#handleWorkerFailure(worker, error) {
		if (worker !== this.worker) return;
		const id = this.activeId;
		this.activeId = null;
		this.#dropWorker();
		if (id) this.requests.reject(id, backendFailure(error, mayRetryWorkerAccess(error)));
		this.#dispatch();
	}

	/**
	 * Runs after the broker has already settled a cancelled or expired request.
	 * A queued request only has to leave its lane; a running one has to take the
	 * worker with it, since the codec call cannot be stopped any other way.
	 */
	#retire(id) {
		if (this.activeId === id) {
			this.activeId = null;
			this.#dropWorker();
		} else {
			removeQueued(this.foregroundQueue, id);
			removeQueued(this.migrationQueue, id);
		}
		queueMicrotask(() => this.#dispatch());
	}

	#dropWorker() {
		const worker = this.worker;
		this.worker = null;
		try { worker?.terminate(); } catch { /* Termination is best effort. */ }
	}
}

function normalizeRequestGeometry(payload, options, compressed) {
	const { frames, channelCount } = validatePcmGeometry(options.frames, options.channelCount);
	const sampleRate = normalizePcmSampleRate(options.sampleRate);
	const byteLength = pcmPayloadByteLength(payload);
	if (compressed ? !byteLength || byteLength > maximumWavPackPayloadBytes(frames, channelCount)
		: byteLength !== pcmRawByteLength(frames, channelCount)) {
		throw new RangeError('PCM codec payload does not match its bounded geometry.');
	}
	return { frames, channelCount, sampleRate };
}

function defaultWorkerFactory() {
	if (typeof Worker !== 'function') {
		throw backendFailure(new Error('WavPack Web Worker is unavailable in this environment.'), false);
	}
	return new Worker(new URL('./worker.js', import.meta.url), {
		type: 'module',
		name: 'soundscaper-wavpack-pcm',
	});
}

function removeQueued(queue, id) {
	const index = queue.indexOf(id);
	if (index >= 0) queue.splice(index, 1);
}

function validDecodedPayload(value, { frames, channelCount }) {
	return (value instanceof ArrayBuffer || ArrayBuffer.isView(value))
		&& value.byteLength === pcmRawByteLength(frames, channelCount);
}

function mayRetryWorkerAccess(error) {
	return !(error instanceof TypeError || ['DataCloneError', 'NotAllowedError', 'NotSupportedError', 'SecurityError'].includes(error?.name));
}

function backendFailure(error, retryable) {
	return markWavPackBackendFailure(
		error instanceof Error ? error : new Error('WavPack worker failed.', { cause: error }), retryable,
	);
}

function deserializeError(value, disposition) {
	const failure = deserializeWorkerError(value, 'WavPack worker failed.', WAVPACK_ERROR_FIELDS);
	if (disposition === 'damage') {
		return new PcmStorageCorruptionError(failure.message, value?.code, { cause: failure });
	}
	return backendFailure(failure, disposition === 'retryable');
}

function abortError() {
	return createWorkerAbortError('PCM codec work was cancelled.');
}
