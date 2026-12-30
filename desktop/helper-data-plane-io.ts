/* SPDX-License-Identifier: AGPL-3.0-only */

/** Streaming file adapter for the digest-bound helper MessagePort data plane. */

import { open, rm } from 'node:fs/promises';

import {
	HELPER_DATA_IN_FLIGHT_CHUNKS_MAXIMUM,
	HELPER_DATA_PLANE_VERSION,
	HelperDataPlaneReceiver,
	HelperDataPlaneSender,
	type HelperDataPlaneBinding,
	type HelperDataPlaneCancelMessage,
	type HelperDataPlaneCancelReason,
	type HelperDataPlaneCompletion,
	type HelperDataPlaneMessage,
	validateHelperDataPlaneBinding,
	validateHelperDataPlaneMessage,
} from './helper-data-plane.ts';
import {
	HelperDataPlaneOutputReceiver,
	assertHelperDataPlaneOutputCompletion,
	type HelperDataPlaneOutputReservation,
	validateHelperDataPlaneOutputReservation,
} from './helper-data-plane-output-reservation.ts';
import {
	HelperDataPlaneInputReceiver,
	type HelperDataPlaneInputReservation,
	validateHelperDataPlaneInputReservation,
} from './helper-data-plane-input-reservation.ts';
import { isSafeIntegerInRange } from '../src/common/foundation/safe-integer-range.ts';

export interface HelperDataPlaneIoPort {
	postMessage(message: unknown): void;
	on(event: 'message' | 'close', listener: (event: unknown) => void): unknown;
	off?(event: 'message' | 'close', listener: (event: unknown) => void): unknown;
	removeListener?(event: 'message' | 'close', listener: (event: unknown) => void): unknown;
	start?(): void;
	close(): void;
}

export interface HelperDataPlaneByteSink {
	write(bytes: Uint8Array): PromiseLike<void> | void;
	complete(): PromiseLike<void> | void;
	abort(reason: unknown): PromiseLike<void> | void;
}

interface HelperDataPlaneFileRequest {
	readonly binding: HelperDataPlaneBinding;
	readonly port: HelperDataPlaneIoPort;
	readonly path: string;
	readonly signal?: AbortSignal;
	readonly localCancelReason?: HelperDataPlaneCancelReason;
}

interface HelperDataPlaneReservedFileRequest {
	readonly reservation: HelperDataPlaneOutputReservation;
	readonly port: HelperDataPlaneIoPort;
	readonly path: string;
	readonly signal?: AbortSignal;
	readonly localCancelReason?: HelperDataPlaneCancelReason;
}

interface HelperDataPlaneReservedSendRequest extends HelperDataPlaneReservedFileRequest {
	readonly completion: HelperDataPlaneCompletion;
}

/** Receive one exact stream into a newly created spool file. */
export async function receiveHelperDataPlaneFile(
	request: HelperDataPlaneFileRequest,
): Promise<HelperDataPlaneCompletion> {
	const binding = validateHelperDataPlaneBinding(request.binding);
	const inbox = new PortInbox(request.port, binding.maximumInFlightChunks);
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	let completed = false;
	let created = false;
	try {
		request.signal?.throwIfAborted();
		handle = await open(request.path, 'wx', 0o600);
		created = true;
		const receiver = new HelperDataPlaneReceiver(binding);
		for (;;) {
			const message = await inbox.next(request.signal);
			if (message.type === 'cancel') {
				receiver.acceptCancel(message);
				throw abortError('The remote helper data-plane sender cancelled the stream.');
			}
			if (message.type === 'chunk') {
				const acknowledgement = receiver.acceptChunk(message);
				const write = await handle.write(
					message.bytes, 0, message.bytes.byteLength, message.offset,
				);
				if (write.bytesWritten !== message.bytes.byteLength) {
					throw new Error('A helper data-plane spool write was incomplete.');
				}
				request.signal?.throwIfAborted();
				request.port.postMessage(acknowledgement);
				continue;
			}
			if (message.type !== 'complete') {
				throw new TypeError('A helper data-plane receiver accepts only chunks, completion, or cancellation.');
			}
			const completion = receiver.acceptComplete(message);
			await handle.sync();
			await handle.close();
			handle = null;
			request.signal?.throwIfAborted();
			completed = true;
			return completion;
		}
	} catch (error) {
		postCancellation(
			request.port,
			binding.streamId,
			request.signal?.aborted ? (request.localCancelReason ?? 'helper-abort') : 'protocol-fault',
		);
		throw request.signal?.aborted ? abortError('The helper data-plane receive was cancelled.') : error;
	} finally {
		inbox.dispose();
		if (handle !== null) await handle.close().catch(() => undefined);
		// Only a spool this call created is cleaned up: 'wx' exists to refuse
		// clobbering, and removing the pre-existing file it refused would turn
		// the refusal into data loss.
		if (created && !completed) await rm(request.path, { force: true }).catch(() => undefined);
		request.port.close();
	}
}

/** Relay one trailer-authenticated input directly into a bounded native-process sink. */
export async function receiveHelperDataPlaneInputStream(request: Readonly<{
	readonly reservation: HelperDataPlaneInputReservation;
	readonly port: HelperDataPlaneIoPort;
	readonly sink: HelperDataPlaneByteSink;
	readonly signal?: AbortSignal;
}>): Promise<HelperDataPlaneCompletion> {
	const reservation = validateHelperDataPlaneInputReservation(request.reservation);
	if (!request.sink || typeof request.sink.write !== 'function'
		|| typeof request.sink.complete !== 'function' || typeof request.sink.abort !== 'function') {
		throw new TypeError('A trailer-authenticated helper input requires an exact native sink.');
	}
	const receiver = new HelperDataPlaneInputReceiver(reservation);
	const peer = new AbortController();
	const signal = request.signal ? AbortSignal.any([request.signal, peer.signal]) : peer.signal;
	const inbox = new PortInbox(request.port, reservation.maximumInFlightChunks, (message) => {
		try { receiver.acceptCancel(message); }
		catch (error) { peer.abort(error); return; }
		peer.abort(abortError('The live helper input sender cancelled its stream.'));
	});
	// The sender must receive the chunk ACK before sending its trailer. A peer
	// close during a write cannot be an orderly completion of that chunk.
	const writeSignal = AbortSignal.any([signal, inbox.closed]);
	try {
		for (;;) {
			const message = await inbox.next(signal);
			if (message.type === 'chunk') {
				const admitted = receiver.acceptChunk(message);
				await awaitNativeSink(() => request.sink.write(admitted.message.bytes), writeSignal);
				writeSignal.throwIfAborted();
				request.port.postMessage(admitted.ack);
				continue;
			}
			if (message.type !== 'complete') {
				throw new TypeError('A live helper input accepts only chunks, completion, or cancellation.');
			}
			const completion = receiver.acceptComplete(message);
			await awaitNativeSink(() => request.sink.complete(), signal);
			signal.throwIfAborted();
			return completion;
		}
	} catch (error) {
		postCancellation(request.port, reservation.streamId,
			request.signal?.aborted ? 'helper-abort' : 'protocol-fault');
		const failure: unknown = request.signal?.aborted
			? abortError('The live helper input receive was cancelled.')
			: signal.aborted ? signal.reason : error;
		const cleanupReason: unknown = request.signal?.aborted ? request.signal.reason : failure;
		try { await request.sink.abort(cleanupReason); }
		catch { /* The transfer failure remains the caller's error. */ }
		throw failure;
	} finally {
		inbox.dispose();
		request.port.close();
	}
}

async function awaitNativeSink(
	operation: () => PromiseLike<void> | void,
	signal: AbortSignal,
): Promise<void> {
	signal.throwIfAborted();
	let removeAbort = (): void => undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		const onAbort = (): void => reject(abortError('The live native-input sink was cancelled.'));
		signal.addEventListener('abort', onAbort, { once: true });
		removeAbort = () => signal.removeEventListener('abort', onAbort);
	});
	const writing = Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); });
	try { await Promise.race([writing, aborted]); }
	catch (error) { signal.throwIfAborted(); throw error; }
	finally { removeAbort(); }
}

/** Receive one digest-on-completion helper output within its pre-negotiated length bound. */
export async function receiveHelperDataPlaneReservedFile(
	request: HelperDataPlaneReservedFileRequest,
): Promise<HelperDataPlaneCompletion> {
	const reservation = validateHelperDataPlaneOutputReservation(request.reservation);
	const inbox = new PortInbox(request.port, reservation.maximumInFlightChunks);
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	let completed = false;
	let created = false;
	try {
		request.signal?.throwIfAborted();
		handle = await open(request.path, 'wx', 0o600);
		created = true;
		const receiver = new HelperDataPlaneOutputReceiver(reservation);
		for (;;) {
			const message = await inbox.next(request.signal);
			if (message.type === 'cancel') {
				receiver.acceptCancel(message);
				throw abortError('The remote helper output sender cancelled the stream.');
			}
			if (message.type === 'chunk') {
				const acknowledgement = receiver.acceptChunk(message);
				const write = await handle.write(
					message.bytes, 0, message.bytes.byteLength, message.offset,
				);
				if (write.bytesWritten !== message.bytes.byteLength) {
					throw new Error('A reserved helper output spool write was incomplete.');
				}
				request.signal?.throwIfAborted();
				request.port.postMessage(acknowledgement);
				continue;
			}
			if (message.type !== 'complete') {
				throw new TypeError('A reserved helper output accepts only chunks or completion.');
			}
			const completion = receiver.acceptComplete(message);
			await handle.sync();
			await handle.close();
			handle = null;
			request.signal?.throwIfAborted();
			completed = true;
			return completion;
		}
	} catch (error) {
		postCancellation(
			request.port,
			reservation.streamId,
			request.signal?.aborted ? (request.localCancelReason ?? 'host-abort') : 'protocol-fault',
		);
		throw request.signal?.aborted ? abortError('The reserved output receive was cancelled.') : error;
	} finally {
		inbox.dispose();
		if (handle !== null) await handle.close().catch(() => undefined);
		// Only a spool this call created is cleaned up: 'wx' exists to refuse
		// clobbering, and removing the pre-existing file it refused would turn
		// the refusal into data loss.
		if (created && !completed) await rm(request.path, { force: true }).catch(() => undefined);
		request.port.close();
	}
}

/** Send one exact spool file with acknowledgement-driven backpressure. */
export async function sendHelperDataPlaneFile(
	request: HelperDataPlaneFileRequest,
): Promise<HelperDataPlaneCompletion> {
	const binding = validateHelperDataPlaneBinding(request.binding);
	if (binding.direction !== 'helper-to-host' && binding.direction !== 'host-to-helper') {
		throw new TypeError('A helper data-plane send file has an unsupported direction.');
	}
	const inbox = new PortInbox(request.port, binding.maximumInFlightChunks);
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		request.signal?.throwIfAborted();
		handle = await open(request.path, 'r');
		const details = await handle.stat();
		if (!details.isFile() || details.size !== binding.byteLength) {
			throw new Error('A helper data-plane source does not match its exact bound byte length.');
		}
		const sender = new HelperDataPlaneSender(binding);
		const buffer = Buffer.allocUnsafe(Math.min(binding.byteLength, binding.maximumChunkBytes));
		let offset = 0;
		while (offset < binding.byteLength) {
			request.signal?.throwIfAborted();
			const length = Math.min(buffer.byteLength, binding.byteLength - offset);
			let filled = 0;
			while (filled < length) {
				const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
				request.signal?.throwIfAborted();
				if (bytesRead === 0) {
					throw new Error('A helper data-plane source ended before its exact byte length.');
				}
				filled += bytesRead;
			}
			const message = sender.createChunk(new Uint8Array(buffer.buffer, buffer.byteOffset, length));
			// Electron reserves the transfer list for MessagePorts, so file chunks use structured clone.
			request.port.postMessage(message);
			const acknowledgement = await inbox.next(request.signal);
			if (acknowledgement.type === 'cancel') {
				sender.acceptCancel(acknowledgement);
				throw abortError('The remote helper data-plane receiver cancelled the stream.');
			}
			sender.acceptAck(acknowledgement);
			offset += length;
		}
		request.signal?.throwIfAborted();
		const complete = sender.complete();
		request.port.postMessage(complete);
		return Object.freeze({
			streamId: complete.streamId,
			byteLength: complete.byteLength,
			sha256: complete.sha256,
		});
	} catch (error) {
		postCancellation(
			request.port,
			binding.streamId,
			request.signal?.aborted ? (request.localCancelReason ?? 'helper-abort') : 'protocol-fault',
		);
		throw request.signal?.aborted ? abortError('The helper data-plane send was cancelled.') : error;
	} finally {
		inbox.dispose();
		if (handle !== null) await handle.close().catch(() => undefined);
		request.port.close();
	}
}

/** Send bytes whose digest was computed after native work, within a closed output reservation. */
export async function sendHelperDataPlaneReservedFile(
	request: HelperDataPlaneReservedSendRequest,
): Promise<HelperDataPlaneCompletion> {
	const reservation = validateHelperDataPlaneOutputReservation(request.reservation);
	const completion = assertHelperDataPlaneOutputCompletion(request.completion, reservation);
	return sendHelperDataPlaneFile({
		binding: {
			dataPlaneVersion: HELPER_DATA_PLANE_VERSION,
			transport: 'message-port',
			streamId: reservation.streamId,
			direction: 'helper-to-host',
			byteLength: completion.byteLength,
			sha256: completion.sha256,
			maximumChunkBytes: reservation.maximumChunkBytes,
			maximumInFlightChunks: reservation.maximumInFlightChunks,
		},
		port: request.port,
		path: request.path,
		...(!!request.signal && { signal: request.signal }),
		...(!!request.localCancelReason && { localCancelReason: request.localCancelReason }),
	});
}

class PortInbox {
	readonly #port: HelperDataPlaneIoPort;
	readonly #closed = new AbortController();
	readonly #listener: (event: unknown) => void;
	readonly #closeListener: () => void;
	readonly #cancel?: (message: HelperDataPlaneCancelMessage) => void;
	readonly #maximumQueuedMessages: number;
	readonly #messages: HelperDataPlaneMessage[] = [];
	readonly #waiters: Array<Readonly<{
		resolve: (value: HelperDataPlaneMessage) => void;
		reject: (error: Error) => void;
		signal?: AbortSignal;
		abort?: () => void;
	}>> = [];
	#failure: Error | null = null;
	#disposed = false;

	constructor(
		port: HelperDataPlaneIoPort,
		maximumQueuedMessages: number,
		cancel?: (message: HelperDataPlaneCancelMessage) => void,
	) {
		if (!port || typeof port.postMessage !== 'function' || typeof port.on !== 'function'
			|| typeof port.close !== 'function') {
			throw new TypeError('A helper data-plane transfer requires one MessagePort.');
		}
		if (!isSafeIntegerInRange(maximumQueuedMessages, 1)
			|| maximumQueuedMessages > HELPER_DATA_IN_FLIGHT_CHUNKS_MAXIMUM) {
			throw new RangeError('A helper data-plane inbox requires its admitted in-flight bound.');
		}
		this.#port = port;
		this.#maximumQueuedMessages = maximumQueuedMessages;
		if (cancel) this.#cancel = cancel;
		this.#listener = (event) => this.#accept(messageData(event));
		this.#closeListener = () => {
			// A sender may close right after posting its trailer. Drain already received messages.
			this.#failure ??= new Error('The helper data-plane peer closed its port.');
			this.#closed.abort(this.#failure);
			this.#rejectWaiters(this.#failure);
		};
		port.on('message', this.#listener);
		port.on('close', this.#closeListener);
		port.start?.();
	}

	get closed(): AbortSignal { return this.#closed.signal; }

	next(signal?: AbortSignal): Promise<HelperDataPlaneMessage> {
		if (this.#disposed) return Promise.reject(this.#failure ?? new Error('The helper data-plane port is closed.'));
		if (signal?.aborted) return Promise.reject(abortError('The helper data-plane stream was cancelled.'));
		const queued = this.#messages.shift();
		if (queued !== undefined) return Promise.resolve(queued);
		if (this.#failure) return Promise.reject(this.#failure);
		return new Promise((resolve, reject) => {
			const waiter: {
				resolve: (value: HelperDataPlaneMessage) => void;
				reject: (error: Error) => void;
				signal?: AbortSignal;
				abort?: () => void;
			} = { resolve, reject };
			if (signal) {
				waiter.signal = signal;
				waiter.abort = () => {
					const index = this.#waiters.indexOf(waiter);
					if (index >= 0) this.#waiters.splice(index, 1);
					reject(abortError('The helper data-plane stream was cancelled.'));
				};
				signal.addEventListener('abort', waiter.abort, { once: true });
			}
			this.#waiters.push(waiter);
		});
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#detach();
		this.#rejectWaiters(new Error('The helper data-plane port was closed.'));
		this.#messages.length = 0;
	}

	#accept(value: unknown): void {
		if (this.#disposed || this.#failure !== null) return;
		let message: HelperDataPlaneMessage;
		try { message = validateHelperDataPlaneMessage(value); }
		catch (error) {
			this.#fail(error instanceof Error ? error : new Error('The helper data-plane message is invalid.'));
			return;
		}
		if (message.type === 'cancel' && this.#cancel) {
			this.#cancel(message);
			return;
		}
		const waiter = this.#waiters.shift();
		if (!waiter) {
			// A cancellation is not backpressure: the peer abandoning the stream
			// while its admitted window is full must be reported as the
			// cancellation it is, not as a queue violation.
			if (message.type !== 'cancel' && this.#messages.length >= this.#maximumQueuedMessages) {
				this.#fail(new Error('The helper data-plane peer exceeded its admitted in-flight queue.'));
				return;
			}
			this.#messages.push(message);
			return;
		}
		if (waiter.abort) waiter.signal?.removeEventListener('abort', waiter.abort);
		waiter.resolve(message);
	}

	#fail(error: Error): void {
		if (this.#disposed) return;
		this.#failure = error;
		this.#disposed = true;
		this.#detach();
		this.#messages.length = 0;
		this.#rejectWaiters(error);
		try { this.#port.close(); } catch { /* The failed inbox is already fenced. */ }
	}

	#detach(): void {
		const remove = this.#port.off ?? this.#port.removeListener;
		remove?.call(this.#port, 'message', this.#listener);
		remove?.call(this.#port, 'close', this.#closeListener);
	}

	#rejectWaiters(error: Error): void {
		for (const waiter of this.#waiters.splice(0)) {
			if (waiter.abort) waiter.signal?.removeEventListener('abort', waiter.abort);
			waiter.reject(error);
		}
	}
}

function messageData(event: unknown): unknown {
	if (event && typeof event === 'object' && Object.hasOwn(event, 'data')) {
		return (event as { data: unknown }).data;
	}
	return event;
}

function postCancellation(
	port: HelperDataPlaneIoPort,
	streamId: string,
	reason: HelperDataPlaneCancelReason,
): void {
	try {
		port.postMessage(Object.freeze({
			dataPlaneVersion: HELPER_DATA_PLANE_VERSION,
			type: 'cancel' as const,
			streamId,
			reason,
		}));
	} catch {
		/* Closing the exact port remains fail-closed if cancellation cannot be posted. */
	}
}

function abortError(message: string): Error {
	const error = new Error(message);
	error.name = 'AbortError';
	return error;
}
