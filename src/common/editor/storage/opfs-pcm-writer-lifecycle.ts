/* SPDX-License-Identifier: AGPL-3.0-only */

import { PcmContainerWriter } from '../wavpack/container.js';
import type { StorageRecord } from './media-records.ts';
import { isOpfsOwnershipConflict } from './opfs-sync-worker-protocol.ts';
import { cleanupFailure } from './source-write-common.ts';

export interface OpfsPcmChunk extends Record<string, unknown> {
	readonly frames: number;
	readonly channelCount: number;
	readonly sampleRate?: number;
	readonly chunkFrames?: number;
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
	readonly abortOpen: () => Promise<unknown>;
	readonly abortRemovesPath?: true;
	readonly invalidate: () => void;
	readonly remove: () => Promise<void>;
}

/** Shared container state machine with backend-specific release and removal ports. */
export function createOpfsPcmWriterLifecycle(options: OpfsPcmWriterLifecycleOptions): OpfsPcmWriter {
	let container: PcmContainerWriter | undefined;
	let closing: Promise<Record<string, unknown>> | undefined;
	let aborting: Promise<void> | undefined;
	let abortStarted = false, released = false, removed = false;
	return { path: options.path, write, close, remove: abort, abort };

	async function write(chunk: OpfsPcmChunk): Promise<void> {
		if (closing || abortStarted) throw closedWriter();
		const geometry = {
			channelCount: Number(chunk.channelCount),
			sampleRate: Number(chunk.sampleRate ?? container?.sampleRate ?? options.metadata.sampleRate ?? 48_000),
			chunkFrames: Number(chunk.chunkFrames ?? container?.chunkFrames ?? options.metadata.chunkFrames ?? chunk.frames),
		};
		if (container && (geometry.channelCount !== container.channelCount
			|| geometry.sampleRate !== container.sampleRate || geometry.chunkFrames !== container.chunkFrames)) {
			throw new RangeError('PCM container geometry changed during a write.');
		}
		container ??= new PcmContainerWriter(options.writable, geometry);
		return container.write(chunk as Parameters<PcmContainerWriter['write']>[0]);
	}

	function close(): Promise<Record<string, unknown>> {
		if (abortStarted) return Promise.reject(closedWriter());
		return closing ??= container?.close() ?? Promise.resolve().then(() => {
			const { channelCount, sampleRate, chunkFrames } = options.metadata;
			container = new PcmContainerWriter(options.writable, {
				channelCount: Number(channelCount ?? 1),
				sampleRate: Number(sampleRate ?? 48_000),
				chunkFrames: Number(chunkFrames ?? 1),
			});
			return container.close();
		});
	}

	function abort(): Promise<void> {
		abortStarted = true;
		return aborting ??= discard().catch((error: unknown) => {
			aborting = undefined;
			throw error;
		});
	}

	async function discard(): Promise<void> {
		const closed = closing ? await closing.then(() => true, () => false) : false;
		await container?.settleWrites();
		let releaseFailure: { readonly error: unknown } | undefined;
		if (!closed && !container?.writableReleased && !released) {
			try {
				await options.abortOpen();
				released = true;
				if (options.abortRemovesPath) {
					removed = true;
					options.invalidate();
				}
			} catch (error) {
				if (options.abortRemovesPath || isOpfsOwnershipConflict(error)) throw error;
				releaseFailure = { error };
			}
		}
		if (!removed) {
			try {
				options.invalidate();
				await options.remove();
				removed = true;
			} catch (error) {
				if (releaseFailure) throw cleanupFailure(releaseFailure.error, error);
				throw error;
			}
		}
		if (releaseFailure) throw releaseFailure.error;
	}
}

function closedWriter(): Error {
	return new Error('The OPFS source writer is closed.');
}
