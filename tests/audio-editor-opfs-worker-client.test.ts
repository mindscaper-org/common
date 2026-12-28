/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	OpfsSyncWorkerClient,
	type OpfsWorkerLike,
} from '../src/common/editor/storage/opfs-sync-worker-client.ts';
import { remainsPending, settle, waitFor } from './helpers/async-test-control.ts';

interface PostedMessage extends Record<string, unknown> {
	readonly id: string;
	readonly type: string;
}

class FakeWorker implements OpfsWorkerLike {
	readonly posted: PostedMessage[] = [];
	readonly transfers: readonly Transferable[][] = [];
	terminated = 0;
	readonly #listeners = new Map<string, Set<(event: MessageEvent) => void>>();
	readonly #respond: (message: PostedMessage) => Record<string, unknown> | null;

	constructor(respond: (message: PostedMessage) => Record<string, unknown> | null) {
		this.#respond = respond;
	}

	postMessage(message: PostedMessage, transfer: readonly Transferable[] = []): void {
		this.posted.push(message);
		(this.transfers as Transferable[][]).push([...transfer]);
		const response = this.#respond(message);
		if (response) queueMicrotask(() => this.emit('message', { data: { id: message.id, ...response } }));
	}

	addEventListener(type: string, listener: (event: MessageEvent) => void): void {
		let listeners = this.#listeners.get(type);
		if (!listeners) {
			listeners = new Set();
			this.#listeners.set(type, listeners);
		}
		listeners.add(listener);
	}

	terminate(): void { this.terminated += 1; }

	emit(type: string, event: Record<string, unknown>): void {
		for (const listener of this.#listeners.get(type) ?? []) listener(event as unknown as MessageEvent);
	}
}

test('OPFS sync worker client detects support before issuing bounded operations', async () => {
	const worker = new FakeWorker((message) => {
		if (message.type === 'initialize') return { type: 'result', result: { supported: true } };
		if (message.type === 'read') {
			return {
				type: 'result',
				result: { size: 9, bytes: Uint8Array.of(3, 4, 5).buffer },
			};
		}
		if (message.type === 'snapshot') {
			return { type: 'result', result: { size: 3, file: new Blob(['abc']) } };
		}
		if (message.type === 'open-writer') return { type: 'result', result: { writerId: 'writer-1' } };
		return { type: 'result', result: null };
	});
	const client = new OpfsSyncWorkerClient({ workerFactory: () => worker });
	const directory = { kind: 'directory' } as FileSystemDirectoryHandle;

	assert.equal(await client.initialize(directory), true);
	const read = await client.read(
		'canonical-pcm-chunk-read',
		'source.scpcm',
		{ offset: 4, length: 3 },
	);
	assert.deepEqual([...read.bytes], [3, 4, 5]);
	assert.equal(read.size, 9);
	const snapshot = await client.snapshot('media-asset-chunk-read', 'media.blob');
	assert.equal(await snapshot.text(), 'abc');

	const writer = await client.openWriter('media-asset-chunk-write', 'media.blob');
	await writer.write(Uint8Array.of(7, 8));
	await writer.close();

	assert.deepEqual(worker.posted.map(({ type }) => type), [
		'initialize',
		'read',
		'snapshot',
		'open-writer',
		'write',
		'close-writer',
		'release-writer',
	]);
	assert.deepEqual(worker.posted[1], {
		id: worker.posted[1].id,
		type: 'read',
		operationId: 'canonical-pcm-chunk-read',
		path: 'source.scpcm',
		offset: 4,
		length: 3,
	});
	assert.equal(worker.transfers[4].length, 1);
	assert.equal((worker.posted[4].bytes as ArrayBuffer).byteLength, 2);

	client.close();
	assert.equal(worker.terminated, 1);
});

test('OPFS sync worker client declines cleanly when capability detection fails', async () => {
	const unsupported = new FakeWorker(() => ({
		type: 'result',
		result: { supported: false },
	}));
	const client = new OpfsSyncWorkerClient({ workerFactory: () => unsupported });

	assert.equal(await client.initialize({} as FileSystemDirectoryHandle), false);
	assert.equal(unsupported.terminated, 1);
	await assert.rejects(
		client.read('media-asset-chunk-read', 'media.blob', { offset: 0, length: 1 }),
		/OPFS synchronous worker is unavailable/u,
	);
});

test('OPFS sync worker client validates the closed operation and range contract before posting', async () => {
	const worker = new FakeWorker(() => ({ type: 'result', result: { supported: true } }));
	const client = new OpfsSyncWorkerClient({ workerFactory: () => worker });
	await client.initialize({} as FileSystemDirectoryHandle);

	await assert.rejects(
		client.read('derivative-payload-read', '../escape.blob', { offset: 0, length: 1 }),
		/safe OPFS path/u,
	);
	await assert.rejects(
		client.read('derivative-payload-read', 'poster.blob', { offset: -1, length: 1 }),
		/non-negative safe OPFS read range/u,
	);
	assert.equal(worker.posted.length, 1);
	client.close();
});

test('OPFS sync worker client propagates cancellation and terminal worker failure', async () => {
	const worker = new FakeWorker((message) => (
		message.type === 'initialize'
			? { type: 'result', result: { supported: true } }
			: null
	));
	const client = new OpfsSyncWorkerClient({ workerFactory: () => worker });
	await client.initialize({} as FileSystemDirectoryHandle);
	const abort = new AbortController();
	const pending = client.read(
		'media-asset-chunk-read',
		'media.blob',
		{ offset: 0, length: 4 },
		abort.signal,
	);
	abort.abort(new Error('stop read'));
	await assert.rejects(pending, /stop read|cancelled/iu);
	assert.equal(worker.posted.at(-1)?.type, 'cancel');

	const failed = client.read('derivative-payload-read', 'poster.blob', { offset: 0, length: 1 });
	worker.emit('error', { error: new Error('worker crashed') });
	await assert.rejects(failed, /worker crashed/u);
	assert.equal(worker.terminated, 1);
});

test('concurrent writer close calls share one flush and one ownership handoff', async () => {
	const { worker, client, writer } = await heldWriterClose();
	try {
		const first = writer.close(), second = writer.close();
		void first.catch(() => undefined);
		void second.catch(() => undefined);
		await waitFor(() => worker.posted.some(({ type }) => type === 'close-writer'), 'native writer close');
		await settle();
		const closing = worker.posted.filter(({ type }) => type === 'close-writer');
		for (const { id } of closing) worker.emit('message', { data: { id, type: 'result', result: { size: 0 } } });
		await Promise.all([first, second]);
		assert.equal(closing.length, 1);
		assert.equal(worker.posted.filter(({ type }) => type === 'release-writer').length, 1);
	} finally { client.close(); }
});

test('a writer cannot acquire another packet while its close is in flight', async () => {
	const { worker, client, writer } = await heldWriterClose();
	try {
		const closing = writer.close();
		void closing.catch(() => undefined);
		await waitFor(() => worker.posted.some(({ type }) => type === 'close-writer'), 'native writer close');
		try {
			await assert.rejects(writer.write(Uint8Array.of(29)), /writer is closed/u);
			assert.ok(!worker.posted.some(({ type }) => type === 'write'));
		} finally {
			const close = worker.posted.find(({ type }) => type === 'close-writer')!;
			worker.emit('message', { data: { id: close.id, type: 'result', result: { size: 0 } } });
			await closing;
		}
	} finally { client.close(); }
});

test('a refused writer close can be retried before ownership handoff', async () => {
	const { worker, client, writer } = await heldWriterClose();
	try {
		const first = writer.close();
		const refused = assert.rejects(first, /temporary close refusal/u);
		const firstPost = worker.posted.at(-1)!;
		worker.emit('message', { data: { id: firstPost.id, type: 'error', error: { name: 'Error', message: 'temporary close refusal' } } });
		await refused;
		const second = writer.close();
		const secondPost = worker.posted.at(-1)!;
		assert.notEqual(secondPost.id, firstPost.id);
		worker.emit('message', { data: { id: secondPost.id, type: 'result', result: { size: 0 } } });
		await second;
		assert.equal(worker.posted.filter(({ type }) => type === 'release-writer').length, 1);
	} finally { client.close(); }
});

test('an already cancelled OPFS write skips the outbound packet copy', async () => {
	const { worker, client, writer } = await heldWriterClose();
	const abort = new AbortController();
	const reason = new Error('Withdraw before making a transferable packet');
	const bytes = Uint8Array.of(11, 53);
	let inspections = 0;
	Object.defineProperty(bytes, 'byteLength', { get() { inspections++; return 2; } });
	try {
		abort.abort(reason);
		await assert.rejects(writer.write(bytes, abort.signal), error => error === reason);
		assert.equal(inspections, 0);
		assert.ok(!worker.posted.some(({ type }) => type === 'write'));
	} finally { await writer.abort(); client.close(); }
});

async function heldWriterClose() {
	const worker = new FakeWorker(message => {
		if (message.type === 'initialize') return { type: 'result', result: { supported: true } };
		if (message.type === 'open-writer') return { type: 'result', result: { writerId: 'staged' } };
		if (message.type === 'close-writer') return null;
		return { type: 'result', result: { removed: true } };
	});
	const client = new OpfsSyncWorkerClient({ workerFactory: () => worker });
	await client.initialize({} as FileSystemDirectoryHandle);
	const writer = await client.openWriter('media-asset-chunk-write', 'owned.blob');
	return { worker, client, writer };
}

test('OPFS sync worker client reclaims a writer returned after its open was cancelled', async () => {
	const worker = new FakeWorker((message) => (
		message.type === 'initialize'
			? { type: 'result', result: { supported: true } }
			: null
	));
	const client = new OpfsSyncWorkerClient({ workerFactory: () => worker });
	await client.initialize({} as FileSystemDirectoryHandle);
	const abort = new AbortController();
	const pending = client.openWriter('media-asset-chunk-write', 'late-writer.blob', abort.signal);
	const open = worker.posted.at(-1)!;
	const reason = new Error('stop open writer');
	const rejected = assert.rejects(pending, (error: unknown) => Object.is(error, reason));
	abort.abort(reason);
	await settle();
	assert.equal(await remainsPending(pending), true);

	worker.emit('message', {
		data: { id: open.id, type: 'result', result: { writerId: 'writer-late' } },
	});
	await settle();
	assert.deepEqual(worker.posted.at(-1), {
		id: worker.posted.at(-1)?.id,
		type: 'abort-writer',
		path: 'late-writer.blob',
		writerId: 'writer-late',
	});
	assert.equal(await remainsPending(pending), true);
	worker.emit('message', {
		data: { id: worker.posted.at(-1)!.id, type: 'result', result: { removed: true } },
	});
	await rejected;
	client.close();
});

test('OPFS sync worker client removes a staged path when close finished after cancellation', async () => {
	const worker = new FakeWorker((message) => {
		if (message.type === 'initialize') return { type: 'result', result: { supported: true } };
		if (message.type === 'open-writer') return { type: 'result', result: { writerId: 'writer-1' } };
		if (message.type === 'abort-writer') return { type: 'result', result: { removed: true } };
		if (message.type === 'remove') return { type: 'result', result: { removed: true } };
		return null;
	});
	const client = new OpfsSyncWorkerClient({ workerFactory: () => worker });
	await client.initialize({} as FileSystemDirectoryHandle);
	const writer = await client.openWriter('media-asset-chunk-write', 'staged.blob');
	const cancellation = new AbortController();
	const closing = writer.close(cancellation.signal);
	const closeRequest = worker.posted.at(-1)!;
	cancellation.abort(new DOMException('Cancelled close.', 'AbortError'));
	await assert.rejects(closing, { name: 'AbortError' });
	worker.emit('message', { data: {
		id: closeRequest.id, type: 'result', result: { size: 0 },
	} });

	await writer.abort();
	assert.equal(worker.posted.at(-1)?.type, 'abort-writer');
	assert.equal(worker.posted.at(-1)?.path, 'staged.blob');
	assert.equal(worker.posted.some(({ type }) => type === 'remove'), false);
	client.close();
});

test('a timed-out writer still reclaims its late identity while the worker remains available', async () => {
	const worker = new FakeWorker((message) => message.type === 'initialize'
		? { type: 'result', result: { supported: true } }
		: null);
	const client = new OpfsSyncWorkerClient({ workerFactory: () => worker, timeoutMs: 20 });
	await client.initialize({} as FileSystemDirectoryHandle);
	try {
		const open = client.openWriter('media-asset-chunk-write', 'late.blob');
		const request = worker.posted.at(-1)!;
		await assert.rejects(open, { name: 'TimeoutError' });
		worker.emit('message', { data: { id: request.id, type: 'result', result: { writerId: 'late-id' } } });
		await settle();
		assert.equal(worker.posted.at(-1)?.type, 'abort-writer');
		assert.equal(worker.posted.at(-1)?.writerId, 'late-id');
		assert.equal(client.isAvailable(), true);
	} finally { client.close(); }
});

test('a cancelled writer refusal cannot dispatch a path-only deletion', async () => {
	const worker = new FakeWorker((message) => {
		if (message.type === 'initialize') return { type: 'result', result: { supported: true } };
		if (message.type === 'remove') return { type: 'result', result: { removed: true } };
		return null;
	});
	const client = new OpfsSyncWorkerClient({ workerFactory: () => worker });
	await client.initialize({} as FileSystemDirectoryHandle);
	const caller = new AbortController();
	const reason = Symbol('cancel losing writer');
	try {
		const opening = client.openWriter('media-asset-chunk-write', 'owned.blob', caller.signal);
		const request = worker.posted.at(-1)!;
		const refused = assert.rejects(opening, error => error === reason);
		caller.abort(reason);
		worker.emit('message', { data: { id: request.id, type: 'error', error: {
			name: 'NoModificationAllowedError', message: 'A prior writer owned this path.',
		} } });
		await refused;
		assert.deepEqual(worker.posted.map(({ type }) => type), ['initialize', 'open-writer', 'cancel']);
	} finally { client.close(); }
});

test('an acquisition cleanup failure retains the cancellation cause without retrying path deletion', async () => {
	const worker = new FakeWorker((message) => {
		if (message.type === 'initialize') return { type: 'result', result: { supported: true } };
		if (message.type === 'remove') return { type: 'result', result: { removed: true } };
		return null;
	});
	const client = new OpfsSyncWorkerClient({ workerFactory: () => worker });
	await client.initialize({} as FileSystemDirectoryHandle);
	const caller = new AbortController();
	const reason = Symbol('cancel failed acquisition');
	try {
		const opening = client.openWriter('media-asset-chunk-write', 'owned.blob', caller.signal);
		const request = worker.posted.at(-1)!;
		const refused = assert.rejects(opening, error => {
			assert.ok(error instanceof AggregateError);
			assert.equal(error.cause, reason);
			const errors: readonly unknown[] = error.errors;
			assert.equal(errors[0], reason);
			assert.ok(errors[1] instanceof Error);
			assert.match(errors[1].message, /acquisition and cleanup/u);
			return true;
		});
		caller.abort(reason);
		worker.emit('message', { data: { id: request.id, type: 'error', error: {
			name: 'AggregateError', message: 'OPFS writer acquisition and cleanup failed.',
		} } });
		await refused;
		assert.deepEqual(worker.posted.map(({ type }) => type), ['initialize', 'open-writer', 'cancel']);
	} finally { client.close(); }
});

test('retried worker aborts finish only the old generation after the runtime forgets its writer', async () => {
	let aborts = 0;
	const worker = new FakeWorker(message => {
		if (message.type === 'initialize') return { type: 'result', result: { supported: true } };
		if (message.type === 'open-writer') return { type: 'result', result: { writerId: 'generation-1' } };
		if (message.type === 'abort-writer') return ++aborts === 1
			? { type: 'error', error: { name: 'Error', message: 'Temporary deletion failure.' } }
			: { type: 'result', result: { removed: false } };
		if (message.type === 'remove') return { type: 'result', result: { removed: false } };
		return null;
	});
	const client = new OpfsSyncWorkerClient({ workerFactory: () => worker });
	try {
		await client.initialize({} as FileSystemDirectoryHandle);
		const writer = await client.openWriter('media-asset-chunk-write', 'guarded.blob');
		await assert.rejects(writer.abort(), /Temporary deletion failure/u);
		await assert.rejects(writer.write(Uint8Array.of(0)), /closed/u);
		await assert.rejects(writer.close(), /closed/u);
		await Promise.all([writer.abort(), writer.abort()]);
		assert.equal(aborts, 2);
		const [remove] = worker.posted.filter(message => message.type === 'remove');
		assert.deepEqual(remove, {
			id: remove?.id, type: 'remove', path: 'guarded.blob', exact: true, generation: 'generation-1',
		});
	} finally { client.close(); }
});

test('a failed ownership handoff can be retried without flushing the native writer again', async () => {
	let handoffs = 0;
	const worker = new FakeWorker(message => {
		switch (message.type) {
			case 'initialize': return { type: 'result', result: { supported: true } };
			case 'open-writer': return { type: 'result', result: { writerId: 'staged' } };
			case 'close-writer': return { type: 'result', result: { size: 2 } };
			case 'release-writer': return ++handoffs === 1
				? { type: 'error', error: { name: 'Error', message: 'Temporary handoff failure.' } }
				: { type: 'result', result: { released: true } };
			default: return null;
		}
	});
	const client = new OpfsSyncWorkerClient({ workerFactory: () => worker });
	try {
		await client.initialize({} as FileSystemDirectoryHandle);
		const writer = await client.openWriter('media-asset-chunk-write', 'handoff.blob');
		await assert.rejects(writer.close(), /Temporary handoff failure/u);
		await assert.rejects(writer.write(Uint8Array.of(0)), /closed/u);
		await Promise.all([writer.close(), writer.close()]);
		assert.equal(worker.posted.filter(message => message.type === 'close-writer').length, 1);
		assert.equal(handoffs, 2);
	} finally { client.close(); }
});

test('discard completes a previously failed handoff before removing the exact closed generation', async () => {
	let handoffs = 0;
	const worker = new FakeWorker(message => {
		switch (message.type) {
			case 'initialize': return { type: 'result', result: { supported: true } };
			case 'open-writer': return { type: 'result', result: { writerId: 'closed-id' } };
			case 'close-writer': return { type: 'result', result: { size: 4 } };
			case 'release-writer': return ++handoffs === 1
				? { type: 'error', error: { name: 'Error', message: 'Temporary handoff failure.' } }
				: { type: 'result', result: { released: true } };
			case 'remove': return { type: 'result', result: { removed: true } };
			default: return null;
		}
	});
	const client = new OpfsSyncWorkerClient({ workerFactory: () => worker });
	try {
		await client.initialize({} as FileSystemDirectoryHandle);
		const writer = await client.openWriter('media-asset-chunk-write', 'handoff.blob');
		await assert.rejects(writer.close(), /Temporary handoff failure/u);
		await writer.discard?.();
		assert.deepEqual(worker.posted.slice(-2).map(message => message.type), ['release-writer', 'remove']);
		assert.equal(worker.posted.at(-1)?.generation, 'closed-id');
	} finally { client.close(); }
});
