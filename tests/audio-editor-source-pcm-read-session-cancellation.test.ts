/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { remainsPending } from './helpers/async-test-control.ts';
import { createSourcePcmReadSession, SOURCE_PCM_READ_SESSION_RELEASED_ERROR_NAME } from '../src/common/editor/storage/source-pcm-read-session.ts';

test('backend AbortError cancellation stays local and preserves the request reason', async () => {
	const readStarted = deferred();
	let reads = 0;
	let releases = 0;
	const session = createSourcePcmReadSession({
		async readChunk(chunkIndex, signal) {
			reads += 1;
			if (reads > 1) {
				return { index: chunkIndex, frames: 1, channels: [Float32Array.of(0.5)] };
			}
			readStarted.resolve();
			return new Promise<never>((_resolve, reject) => {
				signal?.addEventListener('abort', () => {
					const error = new Error('backend cancellation');
					error.name = 'AbortError';
					reject(error);
				}, { once: true });
			});
		},
		async release() { releases += 1; },
		onRelease() { /* The test owns the session directly. */ },
	});
	const request = new AbortController();
	const cancellation = new Error('cancel only this in-flight request');
	const firstRead = session.chunk(0, { signal: request.signal });
	await readStarted.promise;
	request.abort(cancellation);

	await assert.rejects(firstRead, (error) => error === cancellation);
	assert.equal(releases, 0, 'request cancellation must not release the reusable session');
	assert.deepEqual([...((await session.chunk(0)).channels[0])], [0.5]);
	await session.release();
	assert.equal(releases, 1);
});

test('cancelling queued PCM settles immediately without disturbing an active preview read', async () => {
	const opened = deferred();
	const backend = deferred();
	const reads: number[] = [];
	let releases = 0;
	const session = createSourcePcmReadSession({
		async readChunk(index, signal) {
			reads.push(index);
			signal?.throwIfAborted();
			if (index === 0) { opened.resolve(); await backend.promise; }
			return { index, frames: 1, channels: [Float32Array.of(index)] };
		},
		async release() { releases++; }, onRelease() {},
	});
	const first = session.chunk(0);
	await opened.promise;
	const queued = new AbortController();
	const cancellation = new Error('Cancel the queued waveform read.');
	const pending = session.chunk(1, { signal: queued.signal });
	const rejected = assert.rejects(pending, error => error === cancellation);
	queued.abort(cancellation);
	const waitedForOtherRead = await remainsPending(rejected);
	const following = session.chunk(2);
	const successorWaited = await remainsPending(following);
	backend.resolve();
	await first;
	await rejected;
	const successor = await following;
	assert.equal(successor.index, 2);
	assert.equal(releases, 0);
	await session.release();
	assert.deepEqual({ waitedForOtherRead, successorWaited, reads, releases },
		{ waitedForOtherRead: false, successorWaited: true, reads: [0, 2], releases: 1 });
});

test('session release rejects a queued read while keeping its active backend joined', async () => {
	const opened = deferred();
	const backend = deferred();
	const reads: number[] = [];
	let releases = 0;
	const session = createSourcePcmReadSession({
		async readChunk(index) {
			reads.push(index);
			opened.resolve();
			await backend.promise;
			return { index, frames: 1, channels: [Float32Array.of(index)] };
		},
		async release() { releases += 1; }, onRelease() {},
	});
	const retired = { name: SOURCE_PCM_READ_SESSION_RELEASED_ERROR_NAME };
	const active = assert.rejects(session.chunk(0), retired);
	await opened.promise;
	const queued = assert.rejects(session.chunk(1), retired);
	const closing = session.release();
	const queuedWaits = await remainsPending(queued);
	const releaseWaits = await remainsPending(closing);
	backend.resolve();
	await Promise.all([active, queued, closing]);
	assert.deepEqual({ queuedWaits, releaseWaits, reads, releases },
		{ queuedWaits: false, releaseWaits: true, reads: [0], releases: 1 });
});

function deferred(): Readonly<{ promise: Promise<void>; resolve: () => void }> {
	let resolve!: () => void;
	const promise = new Promise<void>((accept) => { resolve = () => accept(); });
	return { promise, resolve };
}
