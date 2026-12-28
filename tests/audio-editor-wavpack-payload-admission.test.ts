/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import { PcmRepository } from '../src/common/editor/storage/pcm-repository.ts';
import { admitWavPackEncoding, type CodecResult } from '../src/common/editor/storage/pcm-wavpack-encode.ts';
import { WavPackCodecClient } from '../src/common/editor/wavpack/client.js';
import { PcmContainerWriter } from '../src/common/editor/wavpack/container.js';
import { decodePcmWithWavPack, encodePcmAdaptively } from '../src/common/editor/wavpack/operations.js';
import {
	crc32, maximumWavPackPayloadBytes, PCM_ENCODING_RAW_F32LE, PCM_ENCODING_WAVPACK_F32_V1,
	unpackOwnedPlanarFloat32, unpackPlanarFloat32,
} from '../src/common/editor/wavpack/pcm.js';
import { loadWavPackWasm } from '../src/common/editor/wavpack/runtime.js';

const geometry = { frames: 1, channelCount: 1, sampleRate: 48_000 };
const rawOptions = { ...geometry, priority: 'foreground', allowRawOnFailure: false };
const decodeOptions = { ...geometry, encoding: PCM_ENCODING_WAVPACK_F32_V1, pcmCrc32: 0 };
const oversized = new DataView(new ArrayBuffer(8 * 1024 * 1024 + 8), 3, 8 * 1024 * 1024);
const raw = Float32Array.of(-0).buffer;
const runtime = await loadWavPackWasm(await readFile(new URL('../src/common/editor/wavpack/wavpack.wasm', import.meta.url)));
const runtimeEncoding = { ...geometry, maximumOutputBytes: maximumWavPackPayloadBytes(1, 1) };
const impossibleCodecUse = () => { throw new Error('Rejected PCM must never reach the codec.'); };

function copiesOf(context: TestContext, byteLength: number) {
	const slice = ArrayBuffer.prototype.slice;
	const copied: number[] = [];
	context.mock.method(ArrayBuffer.prototype, 'slice', function (
		this: ArrayBuffer, start?: number, end?: number,
	) {
		const result = slice.call(this, start, end);
		if (result.byteLength === byteLength) copied.push(result.byteLength);
		return result;
	});
	return copied;
}

for (const operation of ['encode', 'checksum', 'decode'] as const) {
	test(`client ${operation} rejects oversized views before copying bytes`, (context) => {
		const copies = copiesOf(context, oversized.byteLength);
		const client = new WavPackCodecClient({ workerFactory: impossibleCodecUse });
		assert.throws(() => client[operation](oversized, decodeOptions), /bounded geometry/u);
		assert.deepEqual(copies, []);
	});
	test(`a pre-aborted client ${operation} keeps the cancellation reason without copying its input`, async (context) => {
		const payload = new Uint8Array(8_200).subarray(3, 8_195);
		const copies = copiesOf(context, payload.byteLength);
		const reason = new Error('Request superseded');
		const client = new WavPackCodecClient({ workerFactory: impossibleCodecUse });
		await assert.rejects(client[operation](payload, {
			...decodeOptions, frames: 2_048, signal: AbortSignal.abort(reason),
		}), (error: unknown) => error === reason);
		assert.deepEqual(copies, []);
	});
	test(`client ${operation} transfers a single private copy of offset view bytes`, async (context) => {
		const suppliedBytes = new Uint8Array(15).fill(0xff);
		const input = suppliedBytes.subarray(5, 9);
		input.set([3, 1, 4, 2]);
		const copies = copiesOf(context, input.byteLength);
		const worker = new EventTarget();
		const client = new WavPackCodecClient({ workerFactory: () => Object.assign(worker, {
			postMessage(message: { id: string; payload: ArrayBuffer }, transfer: ArrayBuffer[]) {
				const received = structuredClone(message, { transfer });
				assert.equal(message.payload.byteLength, 0);
				assert.deepEqual(Array.from(new Uint8Array(received.payload)), [3, 1, 4, 2]);
				queueMicrotask(() => worker.dispatchEvent(new MessageEvent('message', {
					data: { type: 'result', id: received.id, result: { payload: received.payload } },
				})));
			},
		}) });
		try {
			const pending = client[operation](input, decodeOptions);
			input[0] = 9;
			await pending;
			assert.deepEqual(copies, [input.byteLength]);
			assert.deepEqual(Array.from(input), [9, 1, 4, 2]);
		} finally { client.close(); }
	});
}

test('invalid expected CRCs are rejected before the client copies or dispatches', (context) => {
	const input = new Uint8Array(12).subarray(4, 8);
	const copies = copiesOf(context, input.byteLength);
	const client = new WavPackCodecClient({ workerFactory: impossibleCodecUse });
	try {
		for (const pcmCrc32 of [-1, 0x1_0000_0000, 0.1, NaN, undefined]) {
			assert.throws(() => client.decode(input, { ...decodeOptions, pcmCrc32 }), /CRC-32/u);
			if (pcmCrc32 !== undefined) {
				assert.throws(() => client.checksum(input, { ...geometry, pcmCrc32 }), /CRC-32/u);
			}
		}
		assert.deepEqual(copies, []);
	} finally { client.close(); }
});

test('adaptive encode and both PCM unpackers reject oversized views before copying', (context) => {
	const copies = copiesOf(context, oversized.byteLength);
	assert.throws(() => encodePcmAdaptively(oversized, { ...geometry, runtime }), /geometry/u);
	assert.throws(() => unpackPlanarFloat32(oversized, 1, 1), { code: 'PCM_GEOMETRY_MISMATCH' });
	assert.throws(() => unpackOwnedPlanarFloat32(oversized, 1, 1), { code: 'PCM_GEOMETRY_MISMATCH' });
	assert.deepEqual(copies, []);
});

test('direct WavPack operations admit CRC, geometry, and capacity before native work or input copies', (context) => {
	const copies = copiesOf(context, oversized.byteLength);
	assert.throws(() => runtime.encode(oversized, runtimeEncoding), /expected 4/u);
	assert.throws(() => runtime.decode(oversized, geometry), { code: 'WAVPACK_INVALID_STREAM' });
	assert.deepEqual(copies, []);
	const rawCopies = copiesOf(context, raw.byteLength);
	assert.throws(() => runtime.encode(new DataView(raw), { ...runtimeEncoding, maximumOutputBytes: 0 }), /capacity/u);
	assert.deepEqual(rawCopies, []);
	assert.throws(() => decodePcmWithWavPack(raw, {
		...geometry, pcmCrc32: -1, runtime: { decode: impossibleCodecUse },
	}), /CRC-32/u);
});

test('WavPack runtime roundtrips unaligned bounded views without a JavaScript input copy', (context) => {
	const rawBacking = new Uint8Array(12).fill(0xff);
	rawBacking.set(new Uint8Array(raw), 3);
	const rawView = new DataView(rawBacking.buffer, 3, raw.byteLength);
	const sourceCopies = copiesOf(context, raw.byteLength);
	const compressed = runtime.encode(rawView, runtimeEncoding);
	assert.ok(compressed);
	assert.deepEqual(sourceCopies, []);
	const encodedBacking = new Uint8Array(compressed.byteLength + 9).fill(0xff);
	encodedBacking.set(new Uint8Array(compressed), 5);
	const encodedView = new DataView(encodedBacking.buffer, 5, compressed.byteLength);
	const encodedCopies = copiesOf(context, compressed.byteLength);
	assert.deepEqual(new Uint8Array(runtime.decode(encodedView, geometry)), new Uint8Array(raw));
	assert.deepEqual(encodedCopies, []);
	assert.deepEqual(new Uint8Array(rawView.buffer).subarray(3, 7), new Uint8Array(raw));
});

test('PCM repository rejects invalid source bytes and a cancelled encode before copying', async (context) => {
	const copies = copiesOf(context, oversized.byteLength);
	const pcm = new PcmRepository({ codecFactory: impossibleCodecUse });
	await assert.rejects(pcm.encode(oversized, rawOptions), /declared geometry/u);
	for (const encoding of [PCM_ENCODING_RAW_F32LE, PCM_ENCODING_WAVPACK_F32_V1]) {
		await assert.rejects(pcm.decodeRecord({
			...geometry, encoding, payload: oversized, pcmCrc32: 0,
		}, geometry), { code: 'PCM_RECORD_GEOMETRY' });
	}
	await assert.rejects(pcm.decodeRecord({
		...geometry, encoding: PCM_ENCODING_RAW_F32LE, payload: oversized, pcmCrc32: -1,
	}, geometry), { code: 'PCM_RECORD_GEOMETRY' });
	await assert.rejects(pcm.decodeRecord({
		...geometry, encoding: 'unknown-pcm', payload: oversized, pcmCrc32: 0,
	}, geometry), { code: 'PCM_RECORD_ENCODING' });
	assert.deepEqual(copies, []);
	const reason = new Error('Cancelled before encode');
	const rawCopies = copiesOf(context, raw.byteLength);
	await assert.rejects(pcm.encode(new DataView(raw), { ...rawOptions, signal: AbortSignal.abort(reason) }),
		(error: unknown) => error === reason);
	assert.deepEqual(rawCopies, []);
});

test('PCM container validates supplied packet length, codec, and metadata before copying or writing', async (context) => {
	const copies = copiesOf(context, oversized.byteLength);
	const parts: number[] = [];
	const writer = new PcmContainerWriter({
		async write(part) { parts.push(part.byteLength); },
		async close() {},
	}, { ...geometry, chunkFrames: 1 });
	for (const encoding of [PCM_ENCODING_RAW_F32LE, PCM_ENCODING_WAVPACK_F32_V1]) {
		await assert.rejects(writer.write({ frames: 1, encoding, payload: oversized, pcmCrc32: 0 }), /bounded geometry/u);
	}
	await assert.rejects(writer.write({ frames: 1, encoding: 'unknown-pcm', payload: oversized, pcmCrc32: 0 }), /encoding/u);
	assert.deepEqual(copies, []);
	const rawCopies = copiesOf(context, raw.byteLength);
	await assert.rejects(writer.write({
		frames: 1, encoding: PCM_ENCODING_RAW_F32LE, payload: new DataView(raw), pcmCrc32: -1,
	}), /CRC-32/u);
	assert.deepEqual(rawCopies, []);
	assert.deepEqual(parts, []);
	await writer.write({ frames: 1, encoding: PCM_ENCODING_RAW_F32LE, payload: new DataView(raw), pcmCrc32: crc32(raw) });
	assert.equal((await writer.close()).storedBytes, raw.byteLength);
});

test('codec response admission discards oversized output and invalid decoded data before copying', async (context) => {
	const copies = copiesOf(context, oversized.byteLength);
	const pcmCrc32 = crc32(raw);
	const codec = {
		async encode(): Promise<CodecResult> { return { encoding: PCM_ENCODING_WAVPACK_F32_V1, payload: oversized, pcmCrc32 }; },
		async decode(): Promise<CodecResult> { return { payload: oversized }; },
	};
	const required = { ...rawOptions, pcmCrc32, requireWavPack: true };
	await assert.rejects(admitWavPackEncoding(codec, raw, await codec.encode(), required), /capacity/u);
	await assert.rejects(admitWavPackEncoding(codec, raw, {
		encoding: PCM_ENCODING_RAW_F32LE, payload: oversized, pcmCrc32,
	}, { ...required, requireWavPack: false }), /invalid raw fallback/u);
	await assert.rejects(admitWavPackEncoding(codec, raw, {
		encoding: PCM_ENCODING_WAVPACK_F32_V1, payload: Uint8Array.of(0).buffer, pcmCrc32,
	}, required), /exact source sample bits/u);
	const pcm = new PcmRepository({ codec });
	await assert.rejects(pcm.decodeRecord({
		...decodeOptions, payload: Uint8Array.of(0).buffer,
	}, geometry), { code: 'PCM_CRC_MISMATCH' });
	assert.deepEqual(copies, []);
});

test('PCM repository falls back from an oversized checksum reply without copying it', async (context) => {
	const copies = copiesOf(context, oversized.byteLength);
	class ChecksumCodec extends WavPackCodecClient {
		override async encode(): Promise<never> { return impossibleCodecUse(); }
		override async decode(): Promise<never> { return impossibleCodecUse(); }
		override async checksum(): Promise<CodecResult> {
			return { payload: oversized, pcmCrc32: 0 };
		}
	}
	const pcm = new PcmRepository({ codec: new ChecksumCodec() });
	pcm.setOptimizationMode('speed');
	const input = new Float32Array(2_048).fill(-0.25).buffer;
	const encoded = await pcm.encode(input, { ...rawOptions, frames: 2_048 });
	assert.equal(encoded.payload, input);
	assert.equal(encoded.pcmCrc32, crc32(input));
	assert.deepEqual(copies, []);
});

test('the checksum worker copies a direct view only after admitting its geometry and CRC', async (context) => {
	let receive: (event: { data: unknown }) => void = impossibleCodecUse;
	let reply: (result: { type: string; error?: { code: string }; result?: { payload: ArrayBuffer } }) => void = impossibleCodecUse;
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'self');
	Reflect.set(globalThis, 'self', {
		addEventListener(_type: string, handler: typeof receive) { receive = handler; },
		postMessage(message: Parameters<typeof reply>[0], transfer: ArrayBuffer[] = []) {
			reply(structuredClone(message, { transfer }));
		},
	});
	context.after(() => {
		if (previous) Object.defineProperty(globalThis, 'self', previous);
		else Reflect.deleteProperty(globalThis, 'self');
	});
	await import('../src/common/editor/wavpack/worker.js');
	const request = (payload: ArrayBufferView<ArrayBuffer>, pcmCrc32: number) => (
		new Promise<Parameters<typeof reply>[0]>((resolve) => {
			reply = resolve;
			receive({ data: { ...geometry, type: 'checksum', id: 'direct', payload, pcmCrc32 } });
		})
	);
	const oversizedCopies = copiesOf(context, oversized.byteLength);
	assert.equal((await request(oversized, 0)).type, 'error');
	assert.deepEqual(oversizedCopies, []);
	const offset = new Uint8Array(10).subarray(3, 7);
	offset.set(new Uint8Array(raw));
	const validSizeCopies = copiesOf(context, offset.byteLength);
	assert.equal((await request(offset, (crc32(raw) + 1) >>> 0)).error?.code, 'PCM_CRC_MISMATCH');
	assert.deepEqual(validSizeCopies, []);
	const packet = await request(offset, crc32(raw));
	assert.ok(packet.result);
	assert.deepEqual(new Uint8Array(packet.result.payload), new Uint8Array(raw));
	assert.deepEqual(validSizeCopies, [offset.byteLength]);
	assert.equal(offset.byteLength, raw.byteLength);
});

test('raw fallback verification rejects a checksum mismatch in the stored snapshot', async () => {
	const output = new Uint8Array(12).subarray(3, 7);
	output.set(new Uint8Array(raw));
	Object.defineProperty(output.buffer, 'slice', { value: () => new ArrayBuffer(raw.byteLength) });
	const pcmCrc32 = crc32(raw);
	const codec = {
		async encode(): Promise<CodecResult> {
			return { encoding: PCM_ENCODING_RAW_F32LE, payload: output, pcmCrc32 };
		},
		async decode(): Promise<never> { return impossibleCodecUse(); },
	};
	await assert.rejects(admitWavPackEncoding(codec, raw, await codec.encode(), {
		...rawOptions, pcmCrc32, requireWavPack: false,
	}), /invalid raw fallback data/u);
});
