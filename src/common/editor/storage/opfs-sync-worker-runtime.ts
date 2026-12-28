/* SPDX-License-Identifier: AGPL-3.0-only */

import { clearOpfsWriteReceipt, commitOpfsFileWrite, fileForOpfsWrite, removeOpfsFile } from './opfs-file-mutation.ts';
import { acquireOpfsMutation, opfsMutationConflict, type OpfsMutationLockPort } from './opfs-mutation-lock.ts';

import {
	assertOpfsSyncOperationId,
	MAXIMUM_OPFS_SYNC_CHUNK_BYTES,
	normalizeOpfsReadRange,
	normalizeOpfsWorkerPath,
	opfsNativeExceptionName,
	markOpfsOpenReleased,
	type OpfsSyncOperationId,
} from './opfs-sync-worker-protocol.ts';

export { MAXIMUM_OPFS_SYNC_CHUNK_BYTES } from './opfs-sync-worker-protocol.ts';

interface SyncAccessHandleLike {
	getSize(): number;
	read(buffer: ArrayBufferView, options: { readonly at: number }): number;
	write(buffer: ArrayBufferView, options: { readonly at: number }): number;
	truncate(size: number): void;
	flush(): void;
	close(): void;
}

interface SyncFileHandleLike {
	createSyncAccessHandle(options?: { readonly mode?: string }): Promise<SyncAccessHandleLike>;
	getFile(): Promise<Blob>;
}

interface WorkerWriter {
	readonly id: string;
	readonly path: string;
	readonly operationId: OpfsSyncOperationId;
	readonly access: SyncAccessHandleLike;
	offset: number;
	failure?: { readonly cause: unknown };
}

interface OpfsReadLockPort {
	request<Result>(
		name: string,
		options: { readonly mode: 'exclusive' },
		consume: () => Promise<Result>,
	): Promise<Result>;
}

type OpfsMutationScopeResolver = (directory: FileSystemDirectoryHandle) => Promise<readonly string[]>;

interface OpfsSyncWorkerRuntimeOptions {
	readonly supportsSyncAccessHandles?: () => boolean;
	readonly locks?: OpfsReadLockPort | null;
	readonly mutationLocks?: OpfsMutationLockPort | null;
	readonly resolveMutationScope?: OpfsMutationScopeResolver;
}

interface WorkerRequest extends Record<string, unknown> {
	readonly id?: unknown;
	readonly type?: unknown;
}

/** Worker-owned synchronous OPFS sessions with one closed operation vocabulary. */
export class OpfsSyncWorkerRuntime {
	readonly #supportsSyncAccessHandles: () => boolean;
	readonly #locks: OpfsReadLockPort | null;
	readonly #mutationLocks: OpfsMutationLockPort | null;
	readonly #resolveMutationScope: OpfsMutationScopeResolver;
	readonly #writers = new Map<string, WorkerWriter>();
	readonly #closingOwners = new Map<string, string>();
	readonly #mutationPaths = new Set<string>();
	readonly #originMutations = new Map<string, () => Promise<void>>();
	readonly #active = new Set<string>();
	readonly #cancelled = new Set<string>();
	readonly #reads = new Map<string, Promise<void>>();
	#directory: FileSystemDirectoryHandle | null = null;
	#mutationScope: Promise<readonly string[]> | undefined;
	#initialized = false;

	constructor(options: OpfsSyncWorkerRuntimeOptions = {}) {
		this.#supportsSyncAccessHandles = options.supportsSyncAccessHandles
			?? defaultSupportsSyncAccessHandles;
		const nativeLocks = globalThis.navigator?.locks ?? null;
		this.#locks = options.locks === undefined ? nativeLocks : options.locks;
		this.#mutationLocks = options.mutationLocks ?? null;
		this.#resolveMutationScope = options.resolveMutationScope ?? (directory => Promise.resolve([directory.name]));
	}

	async handle(value: unknown): Promise<Record<string, unknown>> {
		const request = requestRecord(value);
		const type = typeof request.type === 'string' ? request.type : '';
		const id = requestId(request.id);
		if (type === 'cancel') {
			if (this.#active.has(id)) this.#cancelled.add(id);
			return Object.freeze({ cancelled: true });
		}
		if (type === 'initialize') return this.#initialize(request);
		this.#assertInitialized();
		this.#active.add(id);
		try {
			this.#throwIfCancelled(id);
			if (type === 'read' || type === 'snapshot') return await this.#orderedRead(request, id, type);
			if (type === 'open-writer') return await this.#openWriter(request, id);
			if (type === 'write') return this.#write(request, id);
			if (type === 'close-writer') return this.#closeWriter(request, id);
			if (type === 'abort-writer') return await this.#abortWriter(request, id);
			if (type === 'release-writer') return await this.#releaseWriter(request);
			if (type === 'remove') return await this.#remove(request, id);
			if (type === 'remove-before') {
				const { modifiedBefore } = request;
				if (typeof modifiedBefore !== 'number' || !Number.isFinite(modifiedBefore)) {
					throw new TypeError('An OPFS removal cutoff must be finite.');
				}
				return await this.#remove(request, id, modifiedBefore);
			}
			throw new TypeError('A known OPFS worker request type is required.');
		} finally {
			this.#active.delete(id);
			this.#cancelled.delete(id);
		}
	}

	async #orderedRead(request: WorkerRequest, id: string, type: 'read' | 'snapshot'): Promise<Record<string, unknown>> {
		// Some engines grant exclusive access even for read-only handles. Keep
		// overlapping waveform and playback reads on this worker, ordered by file.
		const path = normalizeOpfsWorkerPath(request.path);
		const operationId = readOperation(request.operationId);
		const range = type === 'read' ? normalizeOpfsReadRange(request.offset, request.length) : null;
		const previous = this.#reads.get(path);
		let release!: () => void;
		const completed = new Promise<void>(resolve => { release = resolve; });
		this.#reads.set(path, completed);
		try {
			if (previous) await previous;
			this.#throwIfCancelled(id);
			return await this.#withReadOwner(path, () => this.#read(path, operationId, range, id));
		} finally {
			release();
			if (this.#reads.get(path) === completed) this.#reads.delete(path);
		}
	}

	#initialize(request: WorkerRequest): Record<string, unknown> {
		if (this.#initialized) throw new Error('The OPFS worker is already initialized.');
		this.#initialized = true;
		const supported = this.#supportsSyncAccessHandles();
		const directory = request.directory;
		if (supported && isDirectoryHandle(directory)) this.#directory = directory;
		return Object.freeze({ supported: Boolean(this.#directory) });
	}

	async #read(
		path: string,
		operationId: OpfsSyncOperationId,
		range: ReturnType<typeof normalizeOpfsReadRange> | null,
		id: string,
	): Promise<Record<string, unknown>> {
		this.#throwIfCancelled(id);
		const fileHandle = await this.#fileHandle(path);
		this.#throwIfCancelled(id);
		const access = await createSyncAccess(fileHandle, true);
		let size: number;
		try {
			size = access.getSize();
			if (!Number.isSafeInteger(size) || size < 0) {
				throw new Error('OPFS synchronous access returned an invalid file size.');
			}
			if (range) {
				const { offset, length } = range;
				if (offset + length > size) throw new RangeError('The requested range exceeds the OPFS file.');
				this.#throwIfCancelled(id);
				const bytes = new Uint8Array(length);
				const read = access.read(bytes, { at: offset });
				if (read !== length) throw new Error('OPFS synchronous access returned a short read.');
				return Object.freeze({ operationId, size, bytes: bytes.buffer });
			}
		} finally {
			access.close();
		}
		this.#throwIfCancelled(id);
		const file = await fileHandle.getFile();
		this.#throwIfCancelled(id);
		if (!(file instanceof Blob) || file.size !== size) {
			throw new Error('The OPFS file changed during snapshot acquisition.');
		}
		return Object.freeze({ operationId, size, file });
	}

	/** Keep native access and getFile under the same cross-worker owner. */
	async #withReadOwner<Result>(path: string, consume: () => Promise<Result>): Promise<Result> {
		if (!this.#locks) return consume();
		const name = `scape:opfs-read:${JSON.stringify([this.#directory!.name, path])}`;
		// Firefox logs rejected lock callbacks even when the caller handles the error.
		const outcome = await this.#locks.request(name, { mode: 'exclusive' }, async () => {
			try { return { ok: true, value: await consume() } as const; }
			catch (error) { return { ok: false, error } as const; }
		});
		if (!outcome.ok) throw outcome.error;
		return outcome.value;
	}

	async #openWriter(request: WorkerRequest, requestIdValue: string): Promise<Record<string, unknown>> {
		const operationId = writeOperation(request.operationId);
		const path = normalizeOpfsWorkerPath(request.path);
		try {
			const admission = this.#reserveMutationPath(path);
			if (admission) await admission;
		} catch (error) {
			throw markOpfsOpenReleased(error);
		}
		let creating = false;
		let access: SyncAccessHandleLike | null = null;
		try {
			this.#throwIfCancelled(requestIdValue);
			const fileHandle = syncFileHandle(await fileForOpfsWrite(this.#directory!, path, () => {
				this.#throwIfCancelled(requestIdValue);
				creating = true;
			}));
			this.#throwIfCancelled(requestIdValue);
			access = await createSyncAccess(fileHandle, false);
			this.#throwIfCancelled(requestIdValue);
			const id = crypto.randomUUID();
			await commitOpfsFileWrite(this.#directory!, path, id, creating,
				() => this.#throwIfCancelled(requestIdValue), () => access!.truncate(0));
			this.#closingOwners.delete(path);
			this.#writers.set(id, { id, path, operationId, access, offset: 0 });
			return Object.freeze({ writerId: id });
		} catch (error) {
			try {
				const failures: unknown[] = [];
				try { access?.close(); } catch (failure) { failures.push(failure); }
				// A refused native lock leaves custody with the other context.
				if (creating && (access || opfsNativeExceptionName(error) !== 'NoModificationAllowedError')) {
					try {
						try { await this.#directory!.removeEntry(path); }
						catch (failure) { if (opfsNativeExceptionName(failure) !== 'NotFoundError') throw failure; }
						await clearOpfsWriteReceipt(this.#directory!, path);
					} catch (failure) {
						failures.push(failure);
					}
				}
				if (failures.length) throw new AggregateError([error, ...failures], 'OPFS writer acquisition and cleanup failed.', { cause: error });
				throw markOpfsOpenReleased(error);
			} finally {
				await this.#finishMutationPath(path);
			}
		}
	}

	#write(request: WorkerRequest, requestIdValue: string): Record<string, unknown> {
		const writer = this.#writer(request.writerId);
		this.#throwIfCancelled(requestIdValue);
		const bytes = requestBytes(request.bytes);
		if (bytes.byteLength > MAXIMUM_OPFS_SYNC_CHUNK_BYTES) {
			throw new RangeError('A write exceeds the OPFS worker chunk limit.');
		}
		if (!Number.isSafeInteger(writer.offset + bytes.byteLength)) {
			throw new RangeError('The OPFS worker output size is too large.');
		}
		try {
			const written = writer.access.write(bytes, { at: writer.offset });
			if (written !== bytes.byteLength) throw new Error('OPFS synchronous access returned a short write.');
			writer.offset += written;
			return Object.freeze({ written });
		} catch (cause) {
			writer.failure = { cause };
			throw cause;
		}
	}

	#closeWriter(request: WorkerRequest, requestIdValue: string): Record<string, unknown> {
		const writer = this.#writer(request.writerId);
		this.#throwIfCancelled(requestIdValue);
		let flushError: unknown;
		let closeError: unknown;
		try { writer.access.flush(); } catch (error) { flushError = error; }
		try { writer.access.close(); } catch (error) { closeError = error; }
		this.#writers.delete(writer.id);
		this.#closingOwners.set(writer.path, writer.id);
		this.#mutationPaths.delete(writer.path);
		if (flushError !== undefined && closeError !== undefined) throw new AggregateError(
			[flushError, closeError], 'OPFS writer flush and close both failed.', { cause: flushError },
		);
		if (flushError !== undefined) throw flushError;
		if (closeError !== undefined) throw closeError;
		return Object.freeze({ size: writer.offset });
	}

	async #releaseWriter(request: WorkerRequest): Promise<Record<string, unknown>> {
		const path = normalizeOpfsWorkerPath(request.path);
		const current = this.#closingOwners.get(path);
		if (current && current === request.writerId) {
			this.#closingOwners.delete(path);
			await this.#releaseIdleOriginMutation(path);
		}
		return Object.freeze({ released: true });
	}

	async #abortWriter(request: WorkerRequest, requestIdValue: string): Promise<Record<string, unknown>> {
		const writerId = typeof request.writerId === 'string' ? request.writerId : '';
		const writer = this.#writers.get(writerId);
		const path = writer?.path ?? (request.path === undefined ? undefined : normalizeOpfsWorkerPath(request.path));
		if (!path || (!writer && this.#closingOwners.get(path) !== writerId)) return Object.freeze({ removed: false });
		this.#throwIfCancelled(requestIdValue);
		if (!writer) {
			const admission = this.#reserveMutationPath(path);
			if (admission) await admission;
		}
		this.#writers.delete(writerId);
		this.#closingOwners.delete(path);
		let closeError: unknown;
		try { writer?.access.close(); } catch (error) { closeError = error; }
		try {
			await removeOpfsFile(this.#directory!, path, { generation: writerId });
		} catch (removeError) {
			if (closeError !== undefined) {
				throw new AggregateError([closeError, removeError], 'OPFS writer abort failed.');
			}
			throw removeError;
		} finally {
			await this.#finishMutationPath(path);
		}
		if (closeError !== undefined) throw closeError;
		return Object.freeze({ removed: true });
	}

	async #remove(request: WorkerRequest, requestIdValue: string, modifiedBefore?: number): Promise<Record<string, unknown>> {
		const path = normalizeOpfsWorkerPath(request.path);
		const admission = this.#reserveMutationPath(path);
		if (admission) await admission;
		try {
			this.#throwIfCancelled(requestIdValue);
			const exact = request.exact === true;
			const generation = request.generation;
			if (generation !== undefined && (typeof generation !== 'string' || !generation)) {
				throw new TypeError('An OPFS write receipt is required for writer rollback.');
			}
			const removed = await removeOpfsFile(this.#directory!, path, {
				exact, generation, modifiedBefore, acceptSuperseded: true, beforeRemove: () => this.#throwIfCancelled(requestIdValue),
			});
			if (!removed) return Object.freeze({ removed: false });
			this.#closingOwners.delete(path);
			return exact ? Object.freeze({ removed: true, verified: true }) : Object.freeze({ removed: true });
		} finally {
			await this.#finishMutationPath(path);
		}
	}

	#reserveMutationPath(path: string): Promise<void> | undefined {
		if (this.#mutationPaths.has(path)) throw opfsMutationConflict();
		this.#mutationPaths.add(path);
		if (this.#mutationLocks && !this.#originMutations.has(path)) {
			return this.#acquireOriginMutation(this.#mutationLocks, path);
		}
		return undefined;
	}

	async #acquireOriginMutation(locks: OpfsMutationLockPort, path: string): Promise<void> {
		try {
			const scope = await this.#originMutationScope();
			this.#originMutations.set(path, await acquireOpfsMutation(locks, scope, path));
		} catch (error) {
			this.#mutationPaths.delete(path);
			throw error;
		}
	}

	#originMutationScope(): Promise<readonly string[]> {
		return this.#mutationScope ??= this.#resolveMutationScope(this.#directory!).catch((error: unknown) => {
			this.#mutationScope = undefined;
			throw error;
		});
	}

	#finishMutationPath(path: string): Promise<void> | undefined {
		this.#mutationPaths.delete(path);
		return this.#releaseIdleOriginMutation(path);
	}

	#releaseIdleOriginMutation(path: string): Promise<void> | undefined {
		if (this.#mutationPaths.has(path) || this.#closingOwners.has(path)) return;
		const origin = this.#originMutations.get(path);
		if (!origin) return;
		this.#originMutations.delete(path);
		return origin();
	}

	async #fileHandle(path: string): Promise<SyncFileHandleLike> {
		return syncFileHandle(await this.#directory!.getFileHandle(path));
	}

	#writer(value: unknown): WorkerWriter {
		const id = typeof value === 'string' ? value : '';
		const writer = this.#writers.get(id);
		if (!writer) throw new Error('An unknown OPFS writer was requested.');
		if (writer.failure) throw writer.failure.cause;
		return writer;
	}

	#assertInitialized(): void {
		if (!this.#directory) throw new Error('The OPFS worker is not initialized.');
	}

	#throwIfCancelled(id: string): void {
		if (!this.#cancelled.has(id)) return;
		const error = new Error('The OPFS worker request was cancelled.');
		error.name = 'AbortError';
		throw error;
	}
}


async function createSyncAccess(
	handle: SyncFileHandleLike,
	readOnly: boolean,
): Promise<SyncAccessHandleLike> {
	return handle.createSyncAccessHandle(readOnly ? { mode: 'read-only' } : undefined);
}

function readOperation(value: unknown): OpfsSyncOperationId {
	assertOpfsSyncOperationId(value);
	if (!value.endsWith('-read')) throw new TypeError('An OPFS read operation id is required.');
	return value;
}

function writeOperation(value: unknown): OpfsSyncOperationId {
	assertOpfsSyncOperationId(value);
	if (!value.endsWith('-write')) throw new TypeError('An OPFS write operation id is required.');
	return value;
}

function requestRecord(value: unknown): WorkerRequest {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('An OPFS worker request object is required.');
	}
	return value as WorkerRequest;
}

function requestId(value: unknown): string {
	if (typeof value !== 'string' || !value) throw new TypeError('An OPFS worker request id is required.');
	return value;
}

function requestBytes(value: unknown): Uint8Array {
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	throw new TypeError('OPFS worker writes require binary bytes.');
}

function isDirectoryHandle(value: unknown): value is FileSystemDirectoryHandle {
	return Boolean(value && typeof value === 'object'
		&& typeof (value as { readonly getFileHandle?: unknown }).getFileHandle === 'function'
		&& typeof (value as { readonly removeEntry?: unknown }).removeEntry === 'function');
}

function defaultSupportsSyncAccessHandles(): boolean {
	const scope = globalThis as unknown as {
		readonly FileSystemFileHandle?: { readonly prototype?: { readonly createSyncAccessHandle?: unknown } };
	};
	return typeof scope.FileSystemFileHandle?.prototype?.createSyncAccessHandle === 'function';
}

function syncFileHandle(handle: FileSystemFileHandle): SyncFileHandleLike {
	if (!handle || typeof (handle as unknown as SyncFileHandleLike).createSyncAccessHandle !== 'function') {
		throw new Error('OPFS synchronous access is unavailable.');
	}
	return handle as unknown as SyncFileHandleLike;
}
