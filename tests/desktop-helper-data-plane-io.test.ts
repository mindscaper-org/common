/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, open, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MessageChannel } from 'node:worker_threads';

import { HELPER_DATA_CHUNK_MAXIMUM_BYTES, type HelperDataPlaneBinding } from '../desktop/helper-data-plane.ts';
import {
	HelperDataPlaneInputSender,
	type HelperDataPlaneInputReservation,
} from '../desktop/helper-data-plane-input-reservation.ts';
import {
	receiveHelperDataPlaneFile,
	receiveHelperDataPlaneInputStream,
	receiveHelperDataPlaneReservedFile,
	sendHelperDataPlaneFile,
	type HelperDataPlaneIoPort,
} from '../desktop/helper-data-plane-io.ts';
import { deferred, remainsPending } from './helpers/async-test-control.ts';

const BYTES = Buffer.from('bounded canonical plan bytes');
const LIVE_INPUT: HelperDataPlaneInputReservation = Object.freeze({
	dataPlaneVersion: 1, transport: 'message-port', streamId: 'ab'.repeat(20),
	direction: 'host-to-helper', authentication: 'trailer-sha256-v1',
	byteLength: 1, maximumChunkBytes: 1, maximumInFlightChunks: 1,
});

test('data-plane file IO preserves exact bytes with sequence, digest, and acknowledgement backpressure', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'framescaper-plane-'));
	try {
		const source = join(directory, 'source.bin');
		const destination = join(directory, 'destination.bin');
		await writeFile(source, BYTES);
		const [host, helper] = portPair();
		const transfer = binding('host-to-helper', BYTES, 5, 2);
		const received = receiveHelperDataPlaneFile({ binding: transfer, port: helper, path: destination });
		const sent = sendHelperDataPlaneFile({ binding: transfer, port: host, path: source });
		assert.deepEqual(await Promise.all([sent, received]), [completion(transfer), completion(transfer)]);
		assert.deepEqual(await readFile(destination), BYTES);
		assert.equal(host.maximumUnacknowledged, 1, 'the implementation uses strict one-chunk backpressure');
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a receive refused by an existing spool leaves that existing file alone', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'framescaper-plane-'));
	try {
		const destination = join(directory, 'destination.bin');
		const preexisting = Buffer.from('bytes a previous attempt already spooled');
		await writeFile(destination, preexisting);
		const [, helper] = portPair();
		const transfer = binding('host-to-helper', BYTES, 5, 2);
		// The 'wx' open exists precisely to refuse clobbering; the refusal must
		// not then delete the very file it refused to overwrite.
		await assert.rejects(
			receiveHelperDataPlaneFile({ binding: transfer, port: helper, path: destination }),
			(error: NodeJS.ErrnoException) => error.code === 'EEXIST',
		);
		assert.deepEqual(await readFile(destination), preexisting,
			'a no-clobber refusal must not become data loss');
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('tamper, reordering, oversize chunks, and early completion remove the partial spool', async () => {
	for (const message of [
		{
			dataPlaneVersion: 1, type: 'chunk', streamId: 'ab'.repeat(20), sequence: 1,
			offset: 0, bytes: new Uint8Array([1]),
		},
		{
			dataPlaneVersion: 1, type: 'chunk', streamId: 'ab'.repeat(20), sequence: 0,
			offset: 0, bytes: new Uint8Array(6),
		},
		{
			dataPlaneVersion: 1, type: 'complete', streamId: 'ab'.repeat(20),
			byteLength: BYTES.byteLength, sha256: digest(BYTES),
		},
	] as const) {
		const directory = await mkdtemp(join(tmpdir(), 'framescaper-plane-fault-'));
		try {
			const destination = join(directory, 'partial.bin');
			const [, helper] = portPair();
			const receive = receiveHelperDataPlaneFile({
				binding: binding('host-to-helper', BYTES, 5, 1), port: helper, path: destination,
			});
			helper.peer!.postMessage(message);
			await assert.rejects(receive);
			await assert.rejects(readFile(destination), /ENOENT/u);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
});

test('a cancel arriving on a full in-flight window is a cancellation, not backpressure', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'framescaper-plane-cancel-'));
	try {
		const destination = join(directory, 'partial.bin');
		const [, helper] = portPair();
		const receive = receiveHelperDataPlaneFile({
			binding: binding('host-to-helper', BYTES, 8, 1), port: helper, path: destination,
		});
		// Two frames land before the receiver drains its queue: a valid chunk
		// and the sender's abandonment. The cancel filled the one-deep window,
		// which used to be reported as a queue violation instead of what it is.
		helper.peer!.postMessage({
			dataPlaneVersion: 1, type: 'chunk', streamId: 'ab'.repeat(20), sequence: 0,
			offset: 0, bytes: new Uint8Array(BYTES.subarray(0, 8)),
		});
		helper.peer!.postMessage({
			dataPlaneVersion: 1, type: 'cancel', streamId: 'ab'.repeat(20), reason: 'host-abort',
		});
		await assert.rejects(receive, /cancelled the stream/u,
			'the failure must name the cancellation, not an invented backpressure violation');
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('abort propagates a typed cancellation and closes both stream ends', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'framescaper-plane-abort-'));
	try {
		const [, helper] = portPair();
		const abort = new AbortController();
		const receive = receiveHelperDataPlaneFile({
			binding: binding('host-to-helper', BYTES),
			port: helper,
			path: join(directory, 'partial.bin'),
			signal: abort.signal,
		});
		abort.abort();
		await assert.rejects(receive, (error: unknown) => (
			error instanceof Error && error.name === 'AbortError'
		));
		assert.equal(helper.closed, 1);
		assert.equal(helper.messages.some((message) => (
			typeOf(message) === 'cancel' && streamOf(message) === 'ab'.repeat(20)
		)), true);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a closed peer settles an incomplete data-plane receive', async () => {
	const { port1, port2 } = new MessageChannel();
	const abort = new AbortController();
	const closed = once(port2, 'close');
	const received = receiveHelperDataPlaneInputStream({
		reservation: LIVE_INPUT, port: port2, signal: abort.signal,
		sink: { write() {}, complete() {}, abort() {} },
	});
	const settled = Promise.allSettled([received]);
	try {
		port1.close();
		await closed;
		assert.equal(await remainsPending(settled), false);
		await assert.rejects(received, /closed/iu);
	} finally {
		abort.abort();
		await settled;
	}
});

test('a closed peer interrupts a held native input write', async () => {
	const { port1, port2 } = new MessageChannel();
	const sender = new HelperDataPlaneInputSender(LIVE_INPUT);
	const entered = deferred<void>();
	const write = deferred<void>();
	const abort = new AbortController();
	let aborted = 0;
	const closed = once(port2, 'close');
	const received = receiveHelperDataPlaneInputStream({
		reservation: LIVE_INPUT, port: port2, signal: abort.signal,
		sink: {
			write() { entered.resolve(); return write.promise; },
			complete() {},
			abort() { aborted += 1; write.resolve(); },
		},
	});
	const settled = Promise.allSettled([received]);
	try {
		port1.postMessage(sender.createChunk(Uint8Array.of(7)));
		await entered.promise;
		port1.close();
		await closed;
		assert.equal(await remainsPending(settled), false);
		await assert.rejects(received, /closed/iu);
		assert.equal(aborted, 1);
	} finally {
		abort.abort();
		port1.close();
		await settled;
	}
});

test('peer closure preserves an authenticated trailer while the native sink completes', async () => {
	const { port1, port2 } = new MessageChannel();
	const sender = new HelperDataPlaneInputSender(LIVE_INPUT);
	const entered = deferred<void>();
	const finish = deferred<void>();
	let aborted = 0;
	const closed = once(port2, 'close');
	const received = receiveHelperDataPlaneInputStream({
		reservation: LIVE_INPUT, port: port2,
		sink: {
			write() {},
			complete() { entered.resolve(); return finish.promise; },
			abort() { aborted += 1; },
		},
	});
	const settled = Promise.allSettled([received]);
	try {
		const acknowledged = once(port1, 'message');
		port1.postMessage(sender.createChunk(Uint8Array.of(7)));
		const [acknowledgement] = await acknowledged as [unknown];
		sender.acceptAck(acknowledgement);
		const trailer = sender.complete();
		port1.postMessage(trailer);
		port1.close();
		await closed;
		assert.equal(await remainsPending(settled), true);
		await entered.promise;
		finish.resolve();
		assert.equal((await received).sha256, trailer.sha256);
		assert.equal(aborted, 0);
	} finally {
		port1.close();
		finish.resolve();
		await settled;
	}
});

test('a data-plane receiver preserves a completion sent immediately before peer close', async (context) => {
	const directory = await mkdtemp(join(tmpdir(), 'framescaper-plane-close-'));
	context.after(() => rm(directory, { recursive: true, force: true }));
	const { port1, port2 } = new MessageChannel();
	const destination = join(directory, 'empty.bin');
	const transfer = binding('host-to-helper', Buffer.alloc(0));
	const received = receiveHelperDataPlaneFile({ binding: transfer, port: port2, path: destination });
	port1.postMessage({ ...completion(transfer), dataPlaneVersion: 1, type: 'complete' });
	port1.close();
	assert.deepEqual(await received, completion(transfer));
	assert.equal((await readFile(destination)).byteLength, 0);
});

test('a peer cancel interrupts a held native input write before acknowledging it', async () => {
	const [host, helper] = portPair();
	const sender = new HelperDataPlaneInputSender(LIVE_INPUT);
	const entered = deferred<void>();
	const write = deferred<void>();
	let aborted = 0;
	const received = receiveHelperDataPlaneInputStream({
		reservation: LIVE_INPUT, port: helper,
		sink: {
			write() { entered.resolve(); return write.promise; },
			complete() {},
			abort() { aborted += 1; write.resolve(); },
		},
	});
	const settled = Promise.allSettled([received]);
	try {
		host.postMessage(sender.createChunk(Uint8Array.of(7)));
		await entered.promise;
		host.postMessage(sender.cancel('host-abort'));
		assert.equal(await remainsPending(settled), false);
		await assert.rejects(received, /sender cancelled/iu);
		assert.equal(aborted, 1);
		assert.equal(helper.messages.some((message) => typeOf(message) === 'ack'), false);
	} finally {
		write.resolve();
		await settled;
	}
});

test('local cancellation joins one native sink abort and preserves the cancellation error', async () => {
	const [host, helper] = portPair();
	const sender = new HelperDataPlaneInputSender(LIVE_INPUT);
	const entered = deferred<void>();
	const write = deferred<void>();
	const cleanupEntered = deferred<void>();
	const cleanup = deferred<void>();
	const abort = new AbortController();
	let aborted = 0;
	const received = receiveHelperDataPlaneInputStream({
		reservation: LIVE_INPUT, port: helper, signal: abort.signal,
		sink: {
			write() { entered.resolve(); return write.promise; },
			complete() {},
			async abort() { aborted += 1; cleanupEntered.resolve(); await cleanup.promise; },
		},
	});
	const settled = Promise.allSettled([received]);
	try {
		host.postMessage(sender.createChunk(Uint8Array.of(7)));
		await entered.promise;
		abort.abort();
		await cleanupEntered.promise;
		assert.equal(await remainsPending(settled), true);
		cleanup.reject(new Error('sink cleanup failed'));
		await assert.rejects(received, { name: 'AbortError' });
		assert.equal(aborted, 1);
	} finally {
		cleanup.resolve();
		write.resolve();
		await settled;
	}
});

for (const mode of ['exact', 'reserved'] as const) {
	test(`a cancelled ${mode} file receive removes its spool after sync`, async (context) => {
		const directory = await mkdtemp(join(tmpdir(), 'framescaper-plane-sync-cancel-'));
		context.after(() => rm(directory, { recursive: true, force: true }));
		const source = join(directory, 'source.bin');
		const destination = join(directory, 'destination.bin');
		const bytes = Buffer.of(7);
		await writeFile(source, bytes);
		const prototype = await fileHandlePrototype(source);
		const sync = prototype.sync;
		const entered = deferred<void>();
		const release = deferred<void>();
		context.mock.method(prototype, 'sync', async function (this: FileHandle) {
			entered.resolve();
			await release.promise;
			await sync.call(this);
		});
		const [host, helper] = portPair();
		const abort = new AbortController();
		const transfer = binding('helper-to-host', bytes);
		const request = { port: helper, path: destination, signal: abort.signal };
		const received = mode === 'exact' ? receiveHelperDataPlaneFile({ ...request, binding: transfer })
			: receiveHelperDataPlaneReservedFile({ ...request, reservation: {
				dataPlaneVersion: 1, transport: 'message-port', streamId: transfer.streamId,
				direction: 'helper-to-host', exactByteLength: 1, maximumByteLength: 1,
				maximumChunkBytes: transfer.maximumChunkBytes, maximumInFlightChunks: transfer.maximumInFlightChunks,
			} });
		const settled = Promise.allSettled([received]);
		try {
			host.postMessage({ dataPlaneVersion: 1, type: 'chunk', streamId: transfer.streamId,
				sequence: 0, offset: 0, bytes: Uint8Array.from(bytes) });
			host.postMessage({ ...completion(transfer), dataPlaneVersion: 1, type: 'complete' });
			await entered.promise;
			abort.abort();
			release.resolve();
			await assert.rejects(received, { name: 'AbortError' });
			await assert.rejects(readFile(destination), { code: 'ENOENT' });
		} finally {
			release.resolve();
			await settled;
		}
	});
}

test('sending a short exact file sizes its scratch buffer to the file', async (context) => {
	const directory = await mkdtemp(join(tmpdir(), 'framescaper-plane-send-buffer-'));
	context.after(() => rm(directory, { recursive: true, force: true }));
	const source = join(directory, 'source.bin');
	const bytes = Buffer.of(7);
	await writeFile(source, bytes);
	const [host, helper] = acknowledgingPorts();
	const allocate = Buffer.allocUnsafe;
	const sizes: number[] = [];
	context.mock.method(Buffer, 'allocUnsafe', (size: number) => {
		sizes.push(size);
		return allocate(size);
	});
	const transfer = binding('host-to-helper', bytes, HELPER_DATA_CHUNK_MAXIMUM_BYTES);
	assert.deepEqual(await sendHelperDataPlaneFile({ binding: transfer, port: host, path: source }), completion(transfer));
	assert.equal(Math.max(...sizes), bytes.byteLength);
	assert.equal(typeOf(helper.messages[0]), 'ack');
});

test('a file sender posts only cancellation when a held read returns after abort', async (context) => {
	const directory = await mkdtemp(join(tmpdir(), 'framescaper-plane-send-abort-'));
	context.after(() => rm(directory, { recursive: true, force: true }));
	const source = join(directory, 'source.bin');
	await writeFile(source, BYTES);
	const prototype = await fileHandlePrototype(source);
	const read: PositionalRead = prototype.read;
	const entered = deferred<void>();
	const release = deferred<void>();
	context.mock.method(prototype, 'read', async function (this: FileHandle, buffer: Uint8Array,
		offset: number, length: number, position: number) {
		entered.resolve();
		await release.promise;
		return read.call(this, buffer, offset, length, position);
	});
	const [host] = portPair();
	const abort = new AbortController();
	const sent = sendHelperDataPlaneFile({ binding: binding('host-to-helper'), port: host, path: source, signal: abort.signal });
	await entered.promise;
	abort.abort();
	release.resolve();
	await assert.rejects(sent, { name: 'AbortError' });
	assert.deepEqual(host.messages.map(typeOf), ['cancel']);
});

test('a file sender fills its chunk across short reads and rejects genuine truncation', async (context) => {
	const directory = await mkdtemp(join(tmpdir(), 'framescaper-plane-short-read-'));
	context.after(() => rm(directory, { recursive: true, force: true }));
	const source = join(directory, 'source.bin');
	const bytes = Buffer.of(1, 2, 3, 4);
	await writeFile(source, bytes);
	const prototype = await fileHandlePrototype(source);
	const read: PositionalRead = prototype.read;
	let truncated = false;
	context.mock.method(prototype, 'read', function (this: FileHandle, buffer: Uint8Array,
		offset: number, length: number, position: number) {
		const admitted = position === 0 ? 2 : truncated ? 0 : length;
		return read.call(this, buffer, offset, admitted, position);
	});
	const transfer = binding('host-to-helper', bytes, bytes.byteLength);
	const [host] = acknowledgingPorts();
	assert.deepEqual(await sendHelperDataPlaneFile({ binding: transfer, port: host, path: source }), completion(transfer));
	assert.deepEqual(host.messages.map(typeOf), ['chunk', 'complete']);
	truncated = true;
	const [truncatedHost] = portPair();
	await assert.rejects(sendHelperDataPlaneFile({ binding: transfer, port: truncatedHost, path: source }), /ended before/iu);
	assert.deepEqual(truncatedHost.messages.map(typeOf), ['cancel']);
});

type PositionalRead = (this: FileHandle, buffer: Uint8Array, offset: number, length: number, position: number)
	=> Promise<{ bytesRead: number }>;

async function fileHandlePrototype(path: string): Promise<Pick<FileHandle, 'read' | 'sync'>> {
	const handle = await open(path, 'r');
	const prototype = Object.getPrototypeOf(handle) as Pick<FileHandle, 'read' | 'sync'>;
	await handle.close();
	return prototype;
}

function acknowledgingPorts() {
	const [host, helper] = portPair();
	helper.on('message', ({ data }: { data: unknown }) => {
		if (typeOf(data) !== 'chunk') return;
		const chunk = data as { streamId: string; sequence: number; offset: number; bytes: Uint8Array };
		helper.postMessage({ dataPlaneVersion: 1, type: 'ack', streamId: chunk.streamId,
			sequence: chunk.sequence, receivedBytes: chunk.offset + chunk.bytes.byteLength });
	});
	return [host, helper] as const;
}

function binding(
	direction: HelperDataPlaneBinding['direction'],
	bytes = BYTES,
	maximumChunkBytes = 8,
	maximumInFlightChunks = 2,
): HelperDataPlaneBinding {
	return Object.freeze({
		dataPlaneVersion: 1, transport: 'message-port', streamId: 'ab'.repeat(20),
		direction, byteLength: bytes.byteLength, sha256: digest(bytes),
		maximumChunkBytes, maximumInFlightChunks,
	});
}

function completion(value: HelperDataPlaneBinding) {
	return { streamId: value.streamId, byteLength: value.byteLength, sha256: value.sha256 };
}

function digest(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

class Port extends EventEmitter implements HelperDataPlaneIoPort {
	peer: Port | null = null;
	closed = 0;
	readonly messages: unknown[] = [];
	maximumUnacknowledged = 0;
	#unacknowledged = 0;

	postMessage(message: unknown, transfer: readonly unknown[] = []): void {
		assert.equal(transfer.length, 0, 'Electron only transfers MessagePorts, so file chunks use structured clone');
		this.messages.push(message);
		if (typeOf(message) === 'chunk') {
			this.#unacknowledged += 1;
			this.maximumUnacknowledged = Math.max(this.maximumUnacknowledged, this.#unacknowledged);
		}
		if (typeOf(message) === 'ack') this.peer?.acknowledged();
		const data: unknown = structuredClone(message);
		queueMicrotask(() => this.peer?.emit('message', { data }));
	}

	start(): void {}
	close(): void { this.closed += 1; }
	acknowledged(): void { this.#unacknowledged -= 1; }
}

function portPair(): readonly [Port, Port] {
	const left = new Port();
	const right = new Port();
	left.peer = right;
	right.peer = left;
	return [left, right] as const;
}

function typeOf(value: unknown): unknown {
	return value && typeof value === 'object' ? (value as { type?: unknown }).type : null;
}

function streamOf(value: unknown): unknown {
	return value && typeof value === 'object' ? (value as { streamId?: unknown }).streamId : null;
}
