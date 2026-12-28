/* SPDX-License-Identifier: AGPL-3.0-only */

import type {
	OpfsSyncReadResult,
	OpfsSyncStoragePort,
	OpfsSyncWriter,
} from '../../src/common/editor/storage/opfs-sync-worker-client.ts';
import type { OpfsSyncOperationId } from '../../src/common/editor/storage/opfs-sync-worker-protocol.ts';

interface WorkerCall {
	readonly type: string;
	readonly operationId?: OpfsSyncOperationId;
	readonly path?: string;
	readonly length?: number;
	readonly offset?: number;
}

export class MemorySyncWorker implements OpfsSyncStoragePort {
	readonly files = new Map<string, Uint8Array>();
	readonly calls: WorkerCall[] = [];
	closed = 0;
	failReads = false;

	async initialize(_directory: FileSystemDirectoryHandle): Promise<boolean> {
		this.calls.push({ type: 'initialize' });
		return true;
	}

	async read(
		operationId: OpfsSyncOperationId,
		path: string,
		range: Readonly<{ offset: number; length: number }>,
	): Promise<OpfsSyncReadResult> {
		this.calls.push({ type: 'read', operationId, path, length: range.length, offset: range.offset });
		if (this.failReads) throw new Error('OPFS worker read failed');
		const bytes = this.#file(path);
		if (range.offset + range.length > bytes.byteLength) throw new RangeError('past EOF');
		return { size: bytes.byteLength, bytes: bytes.slice(range.offset, range.offset + range.length) };
	}

	async snapshot(operationId: OpfsSyncOperationId, path: string): Promise<Blob> {
		this.calls.push({ type: 'snapshot', operationId, path });
		return new Blob([exactBuffer(this.#file(path))]);
	}

	async openWriter(operationId: OpfsSyncOperationId, path: string): Promise<OpfsSyncWriter> {
		this.calls.push({ type: 'open-writer', operationId, path });
		this.files.set(path, new Uint8Array());
		let open = true;
		return {
			write: async (bytes) => {
				if (!open) throw new Error('closed');
				this.calls.push({ type: 'write', operationId, path, length: bytes.byteLength });
				const previous = this.#file(path);
				const next = new Uint8Array(previous.byteLength + bytes.byteLength);
				next.set(previous);
				next.set(bytes, previous.byteLength);
				this.files.set(path, next);
			},
			close: async () => {
				if (!open) return;
				open = false;
				this.calls.push({ type: 'close-writer', operationId, path });
			},
			abort: async () => {
				if (!open) return;
				open = false;
				this.calls.push({ type: 'abort-writer', operationId, path });
				this.files.delete(path);
			},
		};
	}

	async remove(path: string): Promise<void> {
		this.calls.push({ type: 'remove', path });
		this.files.delete(path);
	}

	close(): void { this.closed += 1; }

	#file(path: string): Uint8Array {
		const bytes = this.files.get(path);
		if (!bytes) throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
		return bytes;
	}
}

export function workerOnlyRoot(): FileSystemDirectoryHandle {
	const directory = {
		getFileHandle() { throw new Error('The async OPFS path must not be used.'); },
		removeEntry() { throw new Error('The async OPFS path must not be used.'); },
	} as unknown as FileSystemDirectoryHandle;
	return {
		async getDirectoryHandle() { return directory; },
	} as unknown as FileSystemDirectoryHandle;
}

export function exactBuffer(bytes: Uint8Array): ArrayBuffer {
	const buffer = new ArrayBuffer(bytes.byteLength);
	new Uint8Array(buffer).set(bytes);
	return buffer;
}
