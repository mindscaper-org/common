/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PcmRepository } from '../src/common/editor/storage/pcm-repository.ts';
import { isStoredPcmReadDamage, readSourceWithRecovery } from '../src/common/editor/storage/source-read-recovery.ts';
import { WavPackCodecClient } from '../src/common/editor/wavpack/client.js';
import { decodePcmWithWavPack, encodePcmAdaptively } from '../src/common/editor/wavpack/operations.js';
import { crc32, PCM_ENCODING_RAW_F32LE, PCM_ENCODING_WAVPACK_F32_V1 } from '../src/common/editor/wavpack/pcm.js';
import { loadWavPackWasm } from '../src/common/editor/wavpack/runtime.js';
import { deferred } from './helpers/async-test-control.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const samples = createFixtureSamples(4_096, (index) => (index % 17 - 8) / 16);
const geometry = { frames: samples.length, channelCount: 1, sampleRate: 48_000 };
const request = { ...geometry, priority: 'foreground', allowRawOnFailure: true };
const expectedCrc = crc32(samples.buffer);
const runtime = await loadWavPackWasm(await readFile(new URL('../src/common/editor/wavpack/wavpack.wasm', import.meta.url)));
const compressed = encodePcmAdaptively(samples.buffer, { ...geometry, runtime, requireWavPack: true });
assert.equal(compressed.encoding, PCM_ENCODING_WAVPACK_F32_V1);

type CodecRequest = {
	readonly id: string;
	readonly type: 'encode' | 'decode' | 'checksum';
	readonly payload: ArrayBuffer;
	readonly pcmCrc32?: number;
};

type Effect = (port: CodecPort, message: CodecRequest) => void;

class CodecPort extends EventTarget {
	retired = false;
	constructor(readonly handle: Effect) { super(); }
	postMessage(request: CodecRequest, transfer: ArrayBuffer[]): void {
		const message = structuredClone(request, { transfer });
		queueMicrotask(() => { if (!this.retired) this.handle(this, message); });
	}
	terminate(): void { this.retired = true; }
	respond({ id }: CodecRequest, type: string, value: Record<string, unknown> = {}): void {
		this.dispatchEvent(new MessageEvent('message', { data: { id, type, ...value } }));
	}
	reject(message: CodecRequest, code: string, disposition: 'damage' | 'retryable' | 'backend'): void {
		this.respond(message, 'error', { error: { name: 'WavPackRuntimeError', message: code, code }, disposition });
	}
	fail(type: 'error' | 'messageerror'): void {
		const event = new Event(type);
		Object.defineProperty(event, 'error', { value: new Error('The codec transport was interrupted.') });
		this.dispatchEvent(event);
	}
}

function packetResult(value: unknown) {
	assert.ok(value && typeof value === 'object' && 'payload' in value);
	return value;
}

class FixtureCodec extends WavPackCodecClient {
	override encode(input: ArrayBuffer, options: Record<string, unknown>) {
		return super.encode(input, options).then(packetResult);
	}

	override decode(input: ArrayBuffer, options: Record<string, unknown>) {
		return super.decode(input, options).then(packetResult);
	}
}

function exactReply(port: CodecPort, message: CodecRequest) {
	if (message.type === 'decode') {
		const payload = decodePcmWithWavPack(message.payload, { ...geometry, runtime, pcmCrc32: message.pcmCrc32 });
		port.respond(message, 'result', { result: { payload } });
	} else if (message.type === 'encode') {
		port.respond(message, 'result', { result: encodePcmAdaptively(message.payload, { ...geometry, runtime, requireWavPack: true }) });
	} else {
		const pcmCrc32 = crc32(message.payload);
		if (message.pcmCrc32 !== undefined && pcmCrc32 !== message.pcmCrc32) port.reject(message, 'PCM_CRC_MISMATCH', 'damage');
		else port.respond(message, 'result', { result: { pcmCrc32, payload: message.payload } });
	}
}

function fixture(first: Effect = exactReply, firstFactoryError?: Error) {
	const ports: CodecPort[] = [], requests: CodecRequest['type'][] = [];
	let attempted = false;
	const codec = new FixtureCodec({ timeoutMs: 30, workerFactory() {
		if (!attempted && firstFactoryError) {
			attempted = true;
			throw firstFactoryError;
		}
		const port = new CodecPort((current, message) => {
			requests.push(message.type);
			if (requests.length === 1) first(current, message);
			else exactReply(current, message);
		});
		ports.push(port);
		return port;
	} });
	const pcm = new PcmRepository({ codec });
	const read = (signal?: AbortSignal) => pcm.decodeRecord({ ...compressed, ...geometry, index: 0,
		payload: compressed.payload.slice(0) }, geometry, signal);
	const readRaw = (pcmCrc32 = expectedCrc) => pcm.decodeRecord({
		...geometry, index: 0, encoding: PCM_ENCODING_RAW_F32LE, payload: samples.buffer, pcmCrc32,
	}, geometry);
	return { codec, pcm, read, readRaw, ports, requests };
}

const retryOptions = { maximumAttempts: 2, attemptTimeoutMs: 1_000, retryDelayMs: 0, log() {} };

for (const [description, fail, replace] of [
	['worker inactivity', () => {}, true],
	['a worker runtime failure', (port: CodecPort) => { port.fail('error'); }, true],
	['an unreadable worker message', (port: CodecPort) => { port.fail('messageerror'); }, true],
	['a malformed worker response', (port: CodecPort, message: CodecRequest) => { port.respond(message, 'invalid-result'); }, true],
	['a short decoded worker result', (port: CodecPort, message: CodecRequest) => {
		port.respond(message, 'result', { result: { payload: new ArrayBuffer(4) } });
	}, true],
	['an HTTP 503 during WASM startup', (port: CodecPort, message: CodecRequest) => { port.reject(message, 'WAVPACK_LOAD_FAILED', 'retryable'); }, false],
	['an interrupted WASM transfer', (port: CodecPort, message: CodecRequest) => { port.reject(message, 'WAVPACK_FETCH_FAILED', 'retryable'); }, false],
	['a runtime abort that retires the WASM instance', (port: CodecPort, message: CodecRequest) => { port.reject(message, 'WAVPACK_ABORT', 'retryable'); }, false],
] as const) {
	void test(`persisted WavPack retries ${description} and returns exact PCM`, async t => {
		const f = fixture(fail);
		t.after(() => f.codec.close());
		const decoded = await readSourceWithRecovery(f.read, retryOptions);
		assert.deepEqual(decoded.channels, [samples]);
		assert.equal(f.requests.filter(type => type === 'decode').length, 2);
		assert.equal(f.ports.length, replace ? 2 : 1);
		if (replace) assert.equal(f.ports[0]?.retired, true);
	});
}

void test('a transient worker construction failure allows the next immutable read attempt', async t => {
	const f = fixture(exactReply, new DOMException('Worker startup was interrupted.', 'NetworkError'));
	t.after(() => f.codec.close());
	assert.deepEqual((await readSourceWithRecovery(f.read, retryOptions)).channels, [samples]);
	assert.equal(f.ports.length, 1);
	assert.equal(f.requests.filter(type => type === 'decode').length, 1);
});

for (const [code, disposition] of [
	['WAVPACK_ABI_MISMATCH', 'backend'],
	['WAVPACK_LOAD_FAILED', 'backend'],
	['WAVPACK_ALLOCATION_FAILED', 'backend'],
	['WAVPACK_INVALID_STREAM', 'damage'],
] as const) {
	void test(`WavPack preserves the disposition of ${code} without retrying`, async t => {
		const f = fixture((port, message) => { port.reject(message, code, disposition); });
		t.after(() => f.codec.close());
		await assert.rejects(readSourceWithRecovery(f.read, retryOptions),
			error => error instanceof Error && isStoredPcmReadDamage(error) === (disposition === 'damage'));
		assert.deepEqual(f.requests, ['decode']);
	});
}

void test('a closed codec is unavailable without recording damage or starting another worker', async () => {
	const f = fixture();
	f.codec.close();
	await assert.rejects(readSourceWithRecovery(f.read, retryOptions),
		error => error instanceof Error && !isStoredPcmReadDamage(error) && /closed/u.test(error.message));
	assert.equal(f.ports.length, 0);
});

void test('a real raw checksum mismatch leaves the worker available to verify the next good body', async t => {
	const f = fixture();
	t.after(() => f.codec.close());
	await assert.rejects(f.readRaw((expectedCrc ^ 1) >>> 0), isStoredPcmReadDamage);
	assert.deepEqual((await f.readRaw()).channels, [samples]);
	assert.deepEqual(f.requests, ['checksum', 'checksum']);
});

void test('a false checksum failure still uses local verification and keeps offload available', async t => {
	const f = fixture((port, message) => { port.reject(message, 'PCM_CRC_MISMATCH', 'damage'); });
	t.after(() => f.codec.close());
	assert.deepEqual((await f.readRaw()).channels, [samples]);
	assert.deepEqual((await f.readRaw()).channels, [samples]);
	assert.deepEqual(f.requests, ['checksum', 'checksum']);
});

void test('a transient checksum timeout falls back for one read and offloads the next read', async t => {
	const f = fixture(() => {});
	t.after(() => f.codec.close());
	assert.deepEqual((await f.readRaw()).channels, [samples]);
	assert.deepEqual((await f.readRaw()).channels, [samples]);
	assert.equal(f.ports[0]?.retired, true);
	assert.equal(f.ports.length, 2);
	assert.deepEqual(f.requests, ['checksum', 'checksum']);
});

for (const required of [false, true]) {
	void test(`the ${required ? 'required' : 'adaptive'} WavPack encoder can recover after a transient worker failure`, async t => {
		const f = fixture((port, message) => { port.reject(message, 'WAVPACK_LOAD_FAILED', 'retryable'); });
		t.after(() => f.codec.close());
		const options = { ...request, requireWavPack: required };
		const first = f.pcm.encode(samples.buffer, options);
		if (required) await assert.rejects(first, { name: 'RequiredWavPackEncodingError' });
		else assert.equal((await first).encoding, PCM_ENCODING_RAW_F32LE);
		assert.equal((await f.pcm.encode(samples.buffer, options)).encoding, PCM_ENCODING_WAVPACK_F32_V1);
		assert.equal(f.requests.filter(type => type === 'encode').length, 2);
	});
}

void test('an aborted WASM Request preserves its cancellation reason', async () => {
	const reason = Object.freeze({ cancelled: 'WavPack runtime load' });
	const request = new Request('http://127.0.0.1:1/wavpack.wasm', { signal: AbortSignal.abort(reason) });
	await assert.rejects(loadWavPackWasm(request), error => error === reason);
});

void test('a retired encoder failure cannot disable the next owned codec', async () => {
	const entered = deferred<void>();
	const pending = deferred<never>();
	const failure = new Error('Failure from the retired encoder.');
	let factories = 0;
	const repository = new PcmRepository({ codecFactory() {
		const generation = ++factories;
		return {
			async encode(input: ArrayBuffer) {
				if (generation === 1) { entered.resolve(); return pending.promise; }
				return encodePcmAdaptively(input, { ...geometry, runtime, requireWavPack: true });
			},
			async decode(input: ArrayBuffer) {
				return { payload: decodePcmWithWavPack(input, { ...geometry, runtime, pcmCrc32: expectedCrc }) };
			},
			close() {},
		};
	} });
	const options = { ...request, requireWavPack: true };
	const encoding = repository.encode(samples.buffer, options);
	const rejected = assert.rejects(encoding, error => error instanceof Error && error.cause === failure);
	try {
		await entered.promise;
		repository.closeOwnedCodec();
		pending.reject(failure);
		await rejected;
		assert.equal((await repository.encode(samples.buffer, options)).encoding, PCM_ENCODING_WAVPACK_F32_V1);
		assert.equal(factories, 2);
	} finally { repository.closeOwnedCodec(); }
});

void test('a retired checksum request cannot disable offload on a replacement codec', async () => {
	const entered = deferred<void>();
	const requests: number[] = [];
	const repository = new PcmRepository({ codecFactory() {
		const generation = requests.length;
		requests.push(0);
		return new FixtureCodec({ workerFactory() {
			return new CodecPort((port, message) => {
				if (message.type !== 'checksum') { exactReply(port, message); return; }
				requests[generation] = (requests[generation] ?? 0) + 1;
				if (generation === 0) entered.resolve();
				else exactReply(port, message);
			});
		} });
	} });
	const options = { ...request, requireWavPack: true };
	const readRaw = () => repository.decodeRecord({ ...geometry, index: 0,
		encoding: PCM_ENCODING_RAW_F32LE, payload: samples.buffer, pcmCrc32: expectedCrc,
	}, geometry);
	try {
		await repository.encode(samples.buffer, options);
		const reading = readRaw();
		await entered.promise;
		repository.closeOwnedCodec();
		assert.deepEqual((await reading).channels, [samples]);
		await repository.encode(samples.buffer, options);
		assert.deepEqual((await readRaw()).channels, [samples]);
		assert.deepEqual(requests, [1, 1]);
	} finally { repository.closeOwnedCodec(); }
});

void test('a completed but truncated same-origin WASM response is an interrupted transfer', async t => {
	const pinned = await readFile(new URL('../src/common/editor/wavpack/wavpack.wasm', import.meta.url));
	const partial = new Response(pinned.subarray(0, 64), { headers: { 'content-length': String(pinned.byteLength) } });
	Object.defineProperty(partial, 'type', { value: 'basic' });
	t.mock.method(globalThis, 'fetch', async () => partial);
	await assert.rejects(loadWavPackWasm(new URL('http://127.0.0.1:1/wavpack.wasm')), { code: 'WAVPACK_FETCH_FAILED' });
});

void test('WASM accepts a decoded body whose compressed Content-Length differs', async t => {
	const pinned = await readFile(new URL('../src/common/editor/wavpack/wavpack.wasm', import.meta.url));
	const response = new Response(pinned, { headers: { 'content-length': '1024', 'content-encoding': 'br' } });
	Object.defineProperty(response, 'type', { value: 'basic' });
	t.mock.method(globalThis, 'fetch', async () => response);
	assert.equal(typeof (await loadWavPackWasm(new URL('http://127.0.0.1:1/wavpack.wasm'))).decode, 'function');
});
