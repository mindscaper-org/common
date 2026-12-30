/* SPDX-License-Identifier: AGPL-3.0-only */

import { copyUint8ArrayToArrayBuffer } from './binary-copy.ts';
import { createAbortGuard } from '../../foundation/abort-error.ts';
import { WorkerRequestBroker } from '../worker-request-broker.ts';
import { createWorkerRequestId } from '../worker-protocol.ts';
import {
	assertOpfsSyncOperationId,
	deserializeOpfsWorkerError,
	hasOpfsOpenRelease,
	normalizeOpfsReadRange,
	normalizeOpfsWorkerPath,
	type OpfsSyncOperationId,
} from './opfs-sync-worker-protocol.ts';
import { isNonEmptyString } from '../../foundation/scalar-admission.ts';

export const DEFAULT_OPFS_WORKER_NAME = 'soundscaper-opfs-storage';

export interface OpfsWorkerLike {
	postMessage(message: unknown, transfer?: readonly Transferable[]): void;
	addEventListener(type: string, listener: (event: MessageEvent) => void): void;
	terminate(): void;
}

export interface OpfsSyncWorkerClientOptions {
	readonly workerName?: string;
	readonly workerFactory?: (workerName: string) => OpfsWorkerLike;
	readonly timeoutMs?: number;
}

export interface OpfsSyncReadResult {
	readonly size: number;
	readonly bytes: Uint8Array;
}

export interface OpfsSyncWriter {
	/** True while abort reclaims this writer's own path. */
	readonly abortRemovesPath?: true;
	write(bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
	close(signal?: AbortSignal): Promise<void>;
	abort(): Promise<void>;
	/** Explicit staged rollback also reclaims this generation after acknowledged close. */
	discard?(): Promise<void>;
}

type OpfsFailedOpenReceipt = (released: boolean) => void;

export interface OpfsSyncStoragePort {
	readonly ownsFailedOpenCleanup?: true;
	initialize(directory: FileSystemDirectoryHandle): Promise<boolean>;
	isAvailable?(): boolean;
	read(
		operationId: OpfsSyncOperationId,
		path: string,
		range: Readonly<{ offset: number; length: number }>,
		signal?: AbortSignal,
	): Promise<OpfsSyncReadResult>;
	snapshot(operationId: OpfsSyncOperationId, path: string, signal?: AbortSignal): Promise<Blob>;
	openWriter(
		operationId: OpfsSyncOperationId, path: string, signal?: AbortSignal, failedOpen?: OpfsFailedOpenReceipt,
	): Promise<OpfsSyncWriter>;
	remove(path: string): Promise<void>;
	removeExact?(path: string): Promise<boolean>;
	removeBefore?(path: string, modifiedBefore: number): Promise<boolean>;
	close(): void;
}

interface WorkerResponse {
	readonly id?: unknown;
	readonly type?: unknown;
	readonly result?: unknown;
	readonly error?: unknown;
}

interface WorkerReadResult {
	readonly size?: unknown;
	readonly bytes?: unknown;
}

interface WorkerOpenResult {
	readonly writerId?: unknown;
}

interface WorkerAbortResult {
	readonly removed?: unknown;
	readonly verified?: unknown;
}

interface WorkerSnapshotResult {
	readonly size?: unknown;
	readonly file?: unknown;
}

type WorkerOutcome = { readonly ok: true; readonly value: unknown }
	| { readonly ok: false; readonly error: unknown; readonly nativeTerminal: boolean };
interface OwnedWorkerWork {
	readonly normal: Promise<WorkerOutcome>;
	readonly terminal: Promise<WorkerOutcome>;
}

const SIGNAL_ABORTED = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const SIGNAL_REASON = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'reason')!.get!;
const ADD_LISTENER = EventTarget.prototype.addEventListener;
const REMOVE_LISTENER = EventTarget.prototype.removeEventListener;
const throwIfAborted = createAbortGuard('OPFS worker request was cancelled.');
const transferredReads = new WeakMap<OpfsSyncReadResult, OpfsSyncStoragePort>();

let nextRequestId = 1;

/** Consume a native worker's handoff once, through the same port that returned it. */
export function takeOpfsTransferredReadBuffer(port: OpfsSyncStoragePort, result: OpfsSyncReadResult): ArrayBuffer | undefined {
	if (transferredReads.get(result) !== port) return undefined;
	transferredReads.delete(result);
	const { buffer, byteOffset, byteLength } = result.bytes;
	if (buffer instanceof ArrayBuffer && byteOffset === 0 && byteLength === buffer.byteLength) return buffer;
	return undefined;
}

/** Capability-detected request client for the dedicated synchronous OPFS worker. */
export class OpfsSyncWorkerClient implements OpfsSyncStoragePort {
	readonly ownsFailedOpenCleanup = true as const;
	readonly #workerName: string;
	readonly #workerFactory: (workerName: string) => OpfsWorkerLike;
	readonly #broker: WorkerRequestBroker;
	readonly #ownedWriterRequests = new Map<string, (outcome: WorkerOutcome) => void>();
	#worker: OpfsWorkerLike | null = null;
	#initializePromise: Promise<boolean> | null = null;
	#supported = false;
	#closed = false;

	constructor(options: OpfsSyncWorkerClientOptions = {}) {
		this.#workerName = options.workerName ?? DEFAULT_OPFS_WORKER_NAME;
		this.#workerFactory = options.workerFactory ?? defaultWorkerFactory;
		this.#broker = new WorkerRequestBroker({ timeoutMs: options.timeoutMs });
	}

	initialize(directory: FileSystemDirectoryHandle): Promise<boolean> {
		if (this.#closed) return Promise.resolve(false);
		if (!this.#initializePromise) this.#initializePromise = this.#initialize(directory);
		return this.#initializePromise;
	}

	isAvailable(): boolean {
		return !this.#closed && this.#supported && this.#worker !== null;
	}

	async read(
		operationId: OpfsSyncOperationId,
		pathValue: string,
		rangeValue: Readonly<{ offset: number; length: number }>,
		signal?: AbortSignal,
	): Promise<OpfsSyncReadResult> {
		assertOpfsSyncOperationId(operationId);
		if (!operationId.endsWith('-read')) throw new TypeError('An OPFS read operation id is required.');
		const path = normalizeOpfsWorkerPath(pathValue);
		const range = normalizeOpfsReadRange(rangeValue?.offset, rangeValue?.length);
		this.#assertSupported();
		const nativeWorker = typeof Worker === 'function' && this.#worker instanceof Worker;
		const result = await this.#request<WorkerReadResult>({
			type: 'read', operationId, path, ...range,
		}, signal);
		const size = Number(result?.size);
		const bytes = exactBytes(result?.bytes);
		if (!Number.isSafeInteger(size) || size < 0 || bytes.byteLength !== range.length
			|| range.offset + range.length > size) {
			throw new Error('OPFS worker returned an invalid bounded read.');
		}
		const read = Object.freeze({ size, bytes });
		if (nativeWorker && result.bytes instanceof ArrayBuffer) transferredReads.set(read, this);
		return read;
	}

	async openWriter(
		operationId: OpfsSyncOperationId,
		pathValue: string,
		signal?: AbortSignal,
		failedOpen?: OpfsFailedOpenReceipt,
	): Promise<OpfsSyncWriter> {
		let posted = false, released = false;
		let path: string, writerId: string;
		let cancelled = false, reason: unknown;
		const worker = this.#worker;
		const requestId = createWorkerRequestId('opfs', nextRequestId++);
		const postCancel = () => postBestEffort(worker!, { type: 'cancel', id: requestId });
		const cancel = () => {
			if (cancelled) return;
			cancelled = true; reason = Reflect.apply(SIGNAL_REASON, signal, []);
			if (posted) postCancel();
		};
		let listening = false;
		try {
			assertOpfsSyncOperationId(operationId);
			if (!operationId.endsWith('-write')) throw new TypeError('An OPFS write operation id is required.');
			path = normalizeOpfsWorkerPath(pathValue);
			this.#assertSupported();
			if (signal) {
				Reflect.apply(ADD_LISTENER, signal, ['abort', cancel, { once: true }]);
				listening = true;
				if (Reflect.apply(SIGNAL_ABORTED, signal, []) === true) cancel();
			}
			if (cancelled) throw reason;
			posted = true;
			const request = this.#ownedWriterRequest({ type: 'open-writer', operationId, path }, requestId);
			let outcome = await request.normal;
			const interrupt = failedOpen && !outcome.ok && !outcome.nativeTerminal ? { reason: outcome.error } : undefined;
			// A staging lease must outlive the native acquisition and any late reclamation.
			if (interrupt && !cancelled && worker === this.#worker) postCancel();
			if (cancelled || interrupt) outcome = await request.terminal;
			const abandoned = cancelled ? { reason } : interrupt;
			if (!outcome.ok) {
				released = outcome.nativeTerminal && hasOpfsOpenRelease(outcome.error);
				if (!abandoned) {
					if (!outcome.nativeTerminal) void request.terminal.then(late => {
						const writerId = late.ok && openedWriterId(late.value);
						if (writerId) postBestEffort(worker!, { id: createWorkerRequestId('opfs', nextRequestId++), type: 'abort-writer', writerId });
					});
					throw outcome.error;
				}
				if (!outcome.nativeTerminal) throw new AggregateError([abandoned.reason, outcome.error],
					'OPFS worker acquisition terminated before reclamation.', { cause: abandoned.reason });
				if (!released && (failedOpen || (outcome.error instanceof Error && outcome.error.name === 'AggregateError'))) {
					throw writerReclamationFailure(abandoned.reason, outcome.error);
				}
				throw abandoned.reason;
			}
			const identity = openedWriterId(outcome.value);
			if (!identity) {
				const error = new Error('OPFS worker returned an invalid writer identity.');
				this.#failWorker(worker!, error);
				if (abandoned) throw writerReclamationFailure(abandoned.reason, error);
				throw error;
			}
			writerId = identity;
			if (abandoned) {
				try { await this.#finishWriter({ type: 'abort-writer', path, writerId }); released = true; }
				catch (error) { throw writerReclamationFailure(abandoned.reason, error); }
				throw abandoned.reason;
			}
		} catch (error) {
			failedOpen?.(!posted || released);
			throw error;
		} finally {
			if (listening) Reflect.apply(REMOVE_LISTENER, signal, ['abort', cancel]);
		}
		let state: 'open' | 'closed' | 'aborted' = 'open';
		let aborting: Promise<void> | null = null;
		let closing: Promise<void> | undefined;
		let handoff: Promise<void> | undefined;
		let discarding: Promise<void> | undefined;
		const releaseOwner = (): Promise<void> => handoff ??= this.#finishWriter({ type: 'release-writer', path, writerId })
			.then(() => undefined, (error: unknown) => { handoff = undefined; throw error; });
		const abort = (): Promise<void> => {
			if (aborting) return aborting;
			if (state === 'closed') return releaseOwner();
			const retry = state === 'aborted';
			state = 'aborted';
			// Keep the writer closed while allowing a failed cleanup to be retried.
			aborting = Promise.resolve().then(async () => {
				const result = await this.#finishWriter({ type: 'abort-writer', path, writerId }, retry);
				if (result?.removed === false) {
					// The native handle is already gone. Use only its persisted write receipt.
					await this.#finishWriter({ type: 'remove', path, exact: true, generation: writerId });
				}
			}).catch((error: unknown) => { aborting = null; throw error; });
			return aborting;
		};
		const close = (closeSignal?: AbortSignal): Promise<void> => {
			if (state === 'aborted') return Promise.reject(closedWriterError());
			if (closing) return closing;
			if (state === 'closed') return releaseOwner();
			let closed!: () => void;
			let failed!: (error: unknown) => void;
			closing = new Promise((resolve, reject) => { closed = resolve; failed = reject; });
			void this.#request({ type: 'close-writer', writerId }, closeSignal).then(async () => {
				if (state === 'aborted') throw closedWriterError();
				state = 'closed';
				await releaseOwner();
			}).then(closed, (error: unknown) => {
				closing = undefined;
				failed(error);
			});
			return closing;
		};
		return Object.freeze({
			get abortRemovesPath(): true | undefined { return state === 'closed' ? undefined : true; },
			write: async (bytes: Uint8Array, writeSignal?: AbortSignal): Promise<void> => {
				if (state !== 'open' || closing) throw closedWriterError();
				throwIfAborted(writeSignal);
				const payload = copiedBuffer(bytes);
				await this.#request({ type: 'write', writerId, bytes: payload }, writeSignal, [payload]);
			},
			close,
			abort,
			discard: (): Promise<void> => discarding ??= Promise.resolve().then(async () => {
				if (state !== 'closed') return abort();
				await releaseOwner();
				await this.#finishWriter({ type: 'remove', path, exact: true, generation: writerId });
			}).catch((error: unknown) => { discarding = undefined; throw error; }),
		});
	}

	async snapshot(
		operationId: OpfsSyncOperationId,
		pathValue: string,
		signal?: AbortSignal,
	): Promise<Blob> {
		assertOpfsSyncOperationId(operationId);
		if (!operationId.endsWith('-read')) throw new TypeError('An OPFS read operation id is required.');
		const path = normalizeOpfsWorkerPath(pathValue);
		this.#assertSupported();
		const result = await this.#request<WorkerSnapshotResult>({
			type: 'snapshot', operationId, path,
		}, signal);
		const size = Number(result?.size);
		if (!(result?.file instanceof Blob)
			|| !Number.isSafeInteger(size)
			|| size < 0
			|| result.file.size !== size) {
			throw new Error('OPFS worker returned an invalid file snapshot.');
		}
		return result.file;
	}

	async remove(pathValue: string): Promise<void> {
		const path = normalizeOpfsWorkerPath(pathValue);
		this.#assertSupported();
		await this.#finishWriter({ type: 'remove', path });
	}

	async removeExact(pathValue: string): Promise<boolean> {
		const path = normalizeOpfsWorkerPath(pathValue);
		this.#assertSupported();
		return (await this.#finishWriter({ type: 'remove', path, exact: true }))?.verified === true;
	}

	async removeBefore(pathValue: string, modifiedBefore: number): Promise<boolean> {
		const path = normalizeOpfsWorkerPath(pathValue);
		this.#assertSupported();
		return (await this.#finishWriter({ type: 'remove-before', path, modifiedBefore }))?.removed === true;
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#supported = false;
		const error = new Error('OPFS synchronous worker is closed.');
		this.#retireWriterRequests(error);
		this.#broker.dispose(error);
		this.#terminateWorker();
	}

	async #initialize(directory: FileSystemDirectoryHandle): Promise<boolean> {
		try {
			const storage = globalThis.navigator?.storage;
			// Resolve before transfer because some workers cannot resolve a received directory handle.
			const mutationScope = globalThis.navigator?.locks && typeof storage?.getDirectory === 'function'
				? await (await storage.getDirectory()).resolve(directory) : undefined;
			if (this.#closed || mutationScope === null) return false;
			const worker = this.#workerFactory(this.#workerName);
			if (!worker || typeof worker.postMessage !== 'function') return false;
			this.#worker = worker;
			worker.addEventListener('message', (event) => this.#handleMessage(worker, event.data));
			worker.addEventListener('error', (event) => this.#failWorker(
				worker,
				(event as unknown as ErrorEvent).error
					|| new Error((event as unknown as ErrorEvent).message || 'OPFS worker failed.'),
			));
			worker.addEventListener('messageerror', () => this.#failWorker(
				worker,
				new Error('OPFS worker sent an unreadable message.'),
			));
			const result = await this.#request<{ readonly supported?: unknown }>({
				type: 'initialize', directory, mutationScope,
			});
			this.#supported = result?.supported === true;
			if (!this.#supported) this.#terminateWorker();
			return this.#supported;
		} catch {
			this.#supported = false;
			this.#terminateWorker();
			return false;
		}
	}

	#request<Result = unknown>(
		message: Record<string, unknown>,
		signal?: AbortSignal,
		transfer: readonly Transferable[] = [],
	): Promise<Result> {
		const worker = this.#worker;
		if (!worker) return Promise.reject(new Error('OPFS synchronous worker is unavailable.'));
		const id = createWorkerRequestId('opfs', nextRequestId++);
		return this.#broker.request<Result>({
			id,
			signal,
			abortError: () => abortError(signal),
			onAbort: () => postBestEffort(worker, { type: 'cancel', id }),
			post: () => worker.postMessage({ id, ...message }, transfer),
		});
	}

	#ownedWriterRequest(message: Record<string, unknown>, id = createWorkerRequestId('opfs', nextRequestId++)): OwnedWorkerWork {
		const worker = this.#worker;
		if (!worker) {
			const outcome: WorkerOutcome = { ok: false, error: new Error('OPFS synchronous worker is unavailable.'), nativeTerminal: false };
			const terminal = Promise.resolve(outcome);
			return { normal: terminal, terminal };
		}
		let receipt: WorkerOutcome | undefined;
		const terminal = new Promise<WorkerOutcome>(resolve => {
			this.#ownedWriterRequests.set(id, outcome => { receipt = outcome; resolve(outcome); });
		});
		const normal = this.#broker.request({ id, post: () => {
			try { worker.postMessage({ id, ...message }); }
			catch (error) {
				this.#settleWriterRequest(id, { ok: false, error, nativeTerminal: false }); throw error;
			}
		} }).then((value): WorkerOutcome => ({ ok: true, value }), (error: unknown): WorkerOutcome => {
			if (receipt?.ok === false && Object.is(receipt.error, error)) return receipt;
			return { ok: false, error, nativeTerminal: false };
		});
		return { normal, terminal };
	}

	#settleWriterRequest(id: string, outcome: WorkerOutcome): void {
		const settle = this.#ownedWriterRequests.get(id);
		this.#ownedWriterRequests.delete(id);
		settle?.(outcome);
	}

	#retireWriterRequests(error: unknown): void {
		for (const id of this.#ownedWriterRequests.keys()) this.#settleWriterRequest(id, { ok: false, error, nativeTerminal: false });
	}

	async #finishWriter(message: Record<string, unknown>, allowInactive = false): Promise<WorkerAbortResult | undefined> {
		const outcome = await this.#ownedWriterRequest(message).terminal;
		if (!outcome.ok) throw outcome.error;
		if (message.type === 'release-writer') return;
		const result = outcome.value as WorkerAbortResult | null;
		if (result?.removed === true
			|| (result?.removed === false && (message.generation !== undefined || message.type === 'remove-before'))) return result;
		if (result?.removed === false && message.type === 'abort-writer') {
			if (allowInactive) return result;
			throw new DOMException('The OPFS writer no longer owns the staged path.', 'NoModificationAllowedError');
		}
		throw new Error('OPFS worker did not acknowledge path removal.');
	}

	#handleMessage(worker: OpfsWorkerLike, value: unknown): void {
		if (worker !== this.#worker || !value || typeof value !== 'object') return;
		const response = value as WorkerResponse;
		if (typeof response.id !== 'string') return;
		if (response.type === 'result') {
			this.#settleWriterRequest(response.id, { ok: true, value: response.result });
			this.#broker.resolve(response.id, response.result);
		} else if (response.type === 'error') {
			const error = deserializeOpfsWorkerError(response.error);
			this.#settleWriterRequest(response.id, { ok: false, error, nativeTerminal: true });
			this.#broker.reject(response.id, error);
		} else {
			const error = new Error('OPFS worker returned an invalid response.');
			if (this.#ownedWriterRequests.has(response.id)) this.#failWorker(worker, error);
			else this.#broker.reject(response.id, error);
		}
	}

	#failWorker(worker: OpfsWorkerLike, error: unknown): void {
		if (worker !== this.#worker) return;
		this.#supported = false;
		this.#retireWriterRequests(error);
		this.#broker.rejectAll(error);
		this.#terminateWorker();
	}

	#terminateWorker(): void {
		const worker = this.#worker;
		this.#worker = null;
		try { worker?.terminate(); } catch { /* Worker termination is best effort. */ }
	}

	#assertSupported(): void {
		if (!this.#supported || !this.#worker) throw new Error('OPFS synchronous worker is unavailable.');
	}
}

function defaultWorkerFactory(workerName: string): OpfsWorkerLike {
	if (typeof Worker !== 'function') throw new Error('OPFS Web Worker is unavailable in this environment.');
	return new Worker(new URL('./opfs-sync-worker.ts', import.meta.url), {
		type: 'module',
		name: workerName,
	});
}

function exactBytes(value: unknown): Uint8Array {
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) {
		const view = value;
		return new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
	}
	throw new Error('OPFS worker returned invalid bytes.');
}

function copiedBuffer(bytes: Uint8Array): ArrayBuffer {
	if (!(bytes instanceof Uint8Array)) throw new TypeError('OPFS worker writes require Uint8Array bytes.');
	return copyUint8ArrayToArrayBuffer(bytes);
}

function closedWriterError(): Error {
	return new Error('The OPFS synchronous writer is closed.');
}

function abortError(signal?: AbortSignal): Error {
	if (signal?.reason instanceof Error) return signal.reason;
	const error = new Error('OPFS worker request was cancelled.');
	error.name = 'AbortError';
	return error;
}

function writerReclamationFailure(reason: unknown, failure: unknown): AggregateError {
	return new AggregateError([reason, failure], 'Interrupted OPFS writer reclamation failed.', { cause: reason });
}

function openedWriterId(value: unknown): string | null {
	const id = (value as WorkerOpenResult | null)?.writerId;
	return isNonEmptyString(id) ? id : null;
}

function postBestEffort(worker: OpfsWorkerLike, message: Record<string, unknown>): void {
	try { worker.postMessage(message); }
	catch { /* The owning worker may have retired. */ }
}
