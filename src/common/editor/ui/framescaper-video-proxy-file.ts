/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import { DESKTOP_READ_HARD_LIMIT_BYTES } from '../desktop-read-materialization.ts';
import { selectedRangeDescriptorForBlob } from '../desktop-selected-range-blob.ts';
import { MEDIA_CONTENT_DIGEST_CHUNK_BYTES } from '../../media/content-digest.ts';
import { withFramescaperSidecarFile, type FramescaperSidecarFileReader } from './framescaper-sidecar-file.ts';

const throwIfAborted = createAbortGuard('Native proxy selection was cancelled.');

/** The proxy authority retains plain native Blob bytes, rather than a leased range wrapper. */
export async function withFramescaperVideoProxyFile<Value>(
	service: FramescaperSidecarFileReader, descriptor: unknown, signal: AbortSignal | undefined,
	consume: (candidate: Blob) => PromiseLike<Value> | Value,
	assertCurrent?: () => void,
): Promise<Value> {
	let readSignal = signal;
	try {
		throwIfAborted(signal);
		assertCurrent?.();
	} catch (error) {
		if (typeof service.withReadDescriptors !== 'function') throw error;
		// The scoped reader releases a refused native selection before any bytes are read.
		readSignal = AbortSignal.abort(error);
	}
	return withFramescaperSidecarFile(service, descriptor, readSignal, async (body) => {
		throwIfAborted(readSignal);
		if (!selectedRangeDescriptorForBlob(body)) return consume(body);
		if (body.size > DESKTOP_READ_HARD_LIMIT_BYTES) {
			throw new RangeError('The desktop proxy read declared size exceeds its materialization maximum.');
		}
		const parts: Uint8Array<ArrayBuffer>[] = [];
		for (let start = 0; start < body.size; start += MEDIA_CONTENT_DIGEST_CHUNK_BYTES) {
			throwIfAborted(readSignal);
			const end = Math.min(body.size, start + MEDIA_CONTENT_DIGEST_CHUNK_BYTES);
			const bytes = await body.slice(start, end).arrayBuffer();
			throwIfAborted(readSignal);
			if (bytes.byteLength !== end - start) throw new Error('The desktop proxy read returned inexact bytes.');
			parts.push(new Uint8Array(bytes));
		}
		throwIfAborted(readSignal);
		return consume(new Blob(parts, { type: body.type }));
	});
}
