/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	PcmContainerWriter,
	compressionStatistics,
} from '../wavpack/container.js';
import type { StorageRecord } from './media-records.ts';
import { isOpfsOwnershipConflict } from './opfs-sync-worker-protocol.ts';
import { cleanupFailure } from './source-write-common.ts';

export interface OpfsPcmChunk extends Record<string, unknown> {
	readonly frames: number;
	readonly channelCount: number;
	readonly sampleRate: number;
	readonly chunkFrames: number;
}

export interface OpfsPcmWriter {
	readonly path: string;
	write(chunk: OpfsPcmChunk): Promise<void>;
	close(): Promise<Record<string, unknown>>;
	remove(): Promise<void>;
	abort(): Promise<void>;
}

interface PcmContainerWritable {
	write(input: unknown): Promise<unknown>;
	close(): Promise<unknown>;
	abort?(reason?: unknown): Promise<unknown>;
}

interface OpfsPcmWriterLifecycleOptions {
	readonly path: string;
	readonly metadata: StorageRecord;
	readonly writable: PcmContainerWritable;
	readonly closeEmpty: () => Promise<unknown>;
	readonly abortOpen: () => Promise<unknown>;
	readonly abortRemovesPath?: true;
	readonly invalidate: () => void;
	readonly remove: () => Promise<void>;
}

/** Shared container state machine with backend-specific release and removal ports. */
export function createOpfsPcmWriterLifecycle(options: OpfsPcmWriterLifecycleOptions): OpfsPcmWriter {
	let container: PcmContainerWriter | undefined;
	let closing: Promise<Record<string, unknown>> | undefined;
	let releasing: Promise<boolean> | undefined;
	let aborting: Promise<void> | undefined;
	return { path: options.path, write, close, remove: abort, abort };

	function write(chunk: OpfsPcmChunk): Promise<void> {
		if (closing || releasing) return Promise.reject(closedWriter());
		container ??= new PcmContainerWriter(options.writable, {
			channelCount: chunk.channelCount,
			sampleRate: Number(chunk.sampleRate ?? options.metadata.sampleRate ?? 48_000),
			chunkFrames: Number(chunk.chunkFrames ?? options.metadata.chunkFrames ?? chunk.frames),
		});
		return container.write(chunk as Parameters<PcmContainerWriter['write']>[0]);
	}

	function close(): Promise<Record<string, unknown>> {
		if (releasing) return Promise.reject(closedWriter());
		return closing ??= container?.close() ?? Promise.resolve().then(options.closeEmpty).then(() => compressionStatistics());
	}

	async function remove(): Promise<void> {
		options.invalidate();
		await options.remove();
	}

	function abort(): Promise<void> {
		releasing ??= release();
		return aborting ??= releasing.then(removed => removed ? options.invalidate() : remove(), async (error: unknown) => {
			if (options.abortRemovesPath || isOpfsOwnershipConflict(error)) throw error;
			try { await remove(); }
			catch (cleanup) { throw cleanupFailure(error, cleanup); }
			throw error;
		}).catch((error: unknown) => {
			aborting = undefined;
			throw error;
		});
	}

	async function release(): Promise<boolean> {
		const closed = closing ? await closing.then(() => true, () => false) : false;
		await container?.settleWrites();
		if (closed || container?.writableReleased) return false;
		await options.abortOpen();
		return options.abortRemovesPath === true;
	}
}

function closedWriter(): Error {
	return new Error('The OPFS source writer is closed.');
}
