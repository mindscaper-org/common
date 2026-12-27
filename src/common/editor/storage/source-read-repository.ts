/* SPDX-License-Identifier: AGPL-3.0-only */

import { PCM_CONTAINER_STORAGE_TYPE } from '../wavpack/index.js';
import { createAbortGuard } from '../../foundation/abort-error.ts';
import { sameStoredSourceIdentity, type StorageRecord } from './media-records.ts';
import { OwnedSourcePcmReadSessionRepository } from './owned-source-pcm-read-session.ts';
import type { OpfsRepository } from './opfs-repository.ts';
import type { PcmRepository } from './pcm-repository.ts';
import {
	combineSourceReadAbortSignals,
	createSourcePcmReadSession,
	SOURCE_PCM_READ_SESSION_RELEASED_ERROR_NAME,
	sourceGenerationChangedError,
} from './source-pcm-read-session.ts';
import type { SourceRecordRepository } from './source-record-repository.ts';
import { SAMPLE_BLOCK_SOURCE_STORAGE } from './sample-block-source.ts';
import { isGeneratedMidiSource } from './midi-source.ts';

const SESSION_CLEANUP_REASON = new Error('Source PCM read sessions are being released.');
SESSION_CLEANUP_REASON.name = SOURCE_PCM_READ_SESSION_RELEASED_ERROR_NAME;
const throwIfAborted = createAbortGuard('Audio source loading was cancelled.');

export interface SourcePcmChunk {
	readonly index: unknown;
	readonly frames: number;
	readonly channels: readonly Float32Array[];
}

/** One explicitly owned canonical PCM read lifetime. */
export interface SourcePcmReadSession {
	chunk(chunkIndex: number, options?: SourceReadOptions): Promise<SourcePcmChunk>;
	release(): Promise<void>;
}

export interface DestinationAudioBuffer {
	copyToChannel?(source: Float32Array, channel: number, offset?: number): void;
	getChannelData(channel: number): Float32Array;
}

export interface AudioContextLike<Buffer extends DestinationAudioBuffer = DestinationAudioBuffer> {
	createBuffer?(channelCount: number, frameCount: number, sampleRate: number): Buffer;
}

export interface SourceReadRepositoryOptions {
	readonly records: SourceRecordRepository;
	readonly pcm: PcmRepository;
	readonly opfs: OpfsRepository;
	readonly fallback?: SourceReadFallback | null;
}

export interface SourceReadOptions {
	readonly signal?: AbortSignal;
	readonly renderStartFrame?: number;
	readonly expectedSource?: StorageRecord;
}

/** Read-only canonical PCM supplied outside the owned source-record store. */
export interface SourceReadFallback {
	/** Session and streaming reads check the requested generation and owned-source precedence. */
	readonly checksExpectedSource?: true;
	getMetadata(sourceId: string): PromiseLike<StorageRecord | null> | StorageRecord | null;
	openSession?(
		sourceId: string,
		options?: SourceReadOptions,
	): PromiseLike<SourcePcmReadSession | null> | SourcePcmReadSession | null;
	releaseSessions?(sourceIds?: ReadonlySet<string>): PromiseLike<void> | void;
	chunks(sourceId: string, options?: SourceReadOptions): AsyncIterable<SourcePcmChunk>;
	chunk(
		sourceId: string,
		chunkIndex: number,
		options?: SourceReadOptions,
	): PromiseLike<SourcePcmChunk> | SourcePcmChunk;
}

/** Ordered and random-access PCM reads across all source storage formats. */
export class SourceReadRepository {
	readonly #options: SourceReadRepositoryOptions;
	readonly #ownedSessions: OwnedSourcePcmReadSessionRepository;
	readonly #openings = new Set<Readonly<{
		sourceId: string;
		abort: AbortController;
		promise: Promise<SourcePcmReadSession | null>;
	}>>();

	constructor(options: SourceReadRepositoryOptions) {
		this.#options = options;
		this.#ownedSessions = new OwnedSourcePcmReadSessionRepository(options);
	}

	async getMetadata(sourceId: string): Promise<StorageRecord | null> {
		const owned = await this.#options.records.getMetadata(sourceId);
		return owned ?? await this.#options.fallback?.getMetadata(sourceId) ?? null;
	}

	openSession(
		sourceId: string,
		options: SourceReadOptions = {},
	): Promise<SourcePcmReadSession | null> {
		const abort = new AbortController();
		const signals = combineSourceReadAbortSignals(abort.signal, options.signal);
		const expectedSource = options.expectedSource ? { ...options.expectedSource } : undefined;
		const opening = Promise.resolve().then(() => this.#openSession(sourceId, {
			...options,
			expectedSource,
			signal: signals.signal,
		})).finally(signals.dispose);
		const record = Object.freeze({ sourceId, abort, promise: opening });
		this.#openings.add(record);
		void opening.then(
			() => { this.#openings.delete(record); },
			() => { this.#openings.delete(record); },
		);
		return opening;
	}

	async #openSession(
		sourceId: string,
		options: SourceReadOptions,
	): Promise<SourcePcmReadSession | null> {
		const owned = await this.#ownedSessions.openSession(sourceId, options);
		try {
			throwIfAborted(options.signal);
		} catch (error) {
			if (owned) return failOpenedSession(error, owned);
			throw error;
		}
		if (owned) return owned;
		const fallback = this.#options.fallback;
		if (!fallback?.openSession) {
			if (options.expectedSource) throw sourceGenerationChangedError();
			return null;
		}
		const outerExpected = fallback.checksExpectedSource ? undefined : options.expectedSource;
		if (outerExpected) await this.#assertExpectedSourceCurrent(sourceId, outerExpected, options.signal);
		const session = await fallback.openSession(sourceId, options);
		try {
			throwIfAborted(options.signal);
			if (outerExpected) await this.#assertExpectedSourceCurrent(sourceId, outerExpected, options.signal);
		} catch (error) {
			if (session) return failOpenedSession(error, session);
			throw error;
		}
		if (!session && options.expectedSource) throw sourceGenerationChangedError();
		return session && outerExpected ? this.#fencedFallbackSession(sourceId, outerExpected, session) : session;
	}

	/**
	 * Fallback sources carry no copy-on-write generation records, so this fence
	 * rechecks only the admitted metadata identity around every chunk read.
	 */
	#fencedFallbackSession(
		sourceId: string,
		expected: StorageRecord,
		session: SourcePcmReadSession,
	): SourcePcmReadSession {
		return createSourcePcmReadSession({
			readChunk: async (chunkIndex, signal, options) => {
				await this.#assertExpectedSourceCurrent(sourceId, expected, signal);
				const chunk = await session.chunk(chunkIndex, { ...options, signal });
				await this.#assertExpectedSourceCurrent(sourceId, expected, signal);
				return chunk;
			},
			release: () => session.release(),
			onRelease: () => {},
		});
	}

	async releaseSessions(sourceIds?: ReadonlySet<string>): Promise<void> {
		const openings = [...this.#openings].filter((opening) => !sourceIds || sourceIds.has(opening.sourceId));
		for (const opening of openings) opening.abort.abort(SESSION_CLEANUP_REASON);
		const results = await Promise.allSettled([
			...openings.map(({ promise }) => promise),
			this.#ownedSessions.releaseSessions(sourceIds),
			Promise.resolve().then(() => this.#options.fallback?.releaseSessions?.(sourceIds)),
		]);
		const seenFailures = new Set<unknown>();
		const failures = results
			.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
			.filter(({ reason }) => reason !== SESSION_CLEANUP_REASON)
			.map(({ reason }) => reason as unknown)
			.filter((failure) => {
				if (seenFailures.has(failure)) return false;
				seenFailures.add(failure);
				return true;
			});
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) {
			throw new AggregateError(failures, 'Source PCM read-session cleanup failed.');
		}
	}

	async *chunks(
		sourceId: string,
		{ signal }: SourceReadOptions = {},
	): AsyncGenerator<SourcePcmChunk> {
		throwIfAborted(signal);
		yield* this.#chunks(sourceId, new Map(), signal);
		throwIfAborted(signal);
	}

	async chunk(sourceId: string, chunkIndex: number, { signal }: SourceReadOptions = {}): Promise<SourcePcmChunk> {
		if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) throw new RangeError('Source chunk index must be a non-negative integer.');
		throwIfAborted(signal);
		const result = await this.#chunk(sourceId, chunkIndex, new Set(), signal);
		throwIfAborted(signal);
		return result;
	}

	async loadAudioBuffer<Buffer extends DestinationAudioBuffer>(sourceId: string, audioContext: AudioContextLike<Buffer>): Promise<Buffer> {
		if (!audioContext?.createBuffer) throw new TypeError('An AudioContext is required to load a source.');
		const source = await this.getMetadata(sourceId);
		if (!source) throw new Error('The requested audio source could not be found.');
		const frameCount = nonNegativeInteger(source.frameCount ?? source.frameLength, 0);
		const channelCount = nonNegativeInteger(source.channelCount, 0);
		if (!frameCount || !channelCount) throw new Error('The stored audio source metadata is invalid.');
		const buffer = audioContext.createBuffer(channelCount, frameCount, Number(source.sampleRate) || 48_000);
		const generations = new Map<string, StorageRecord>();
		let offset = 0;
		for await (const { frames, channels } of this.#chunks(sourceId, generations, undefined, source)) {
			if (!Number.isSafeInteger(frames) || frames < 1 || offset + frames > frameCount
				|| channels.length !== channelCount || channels.findIndex((data) => data?.length !== frames) !== -1) {
				throw new Error('A stored audio source chunk has invalid geometry.');
			}
			for (let channel = 0; channel < channelCount; channel += 1) {
				const data = channels[channel]!;
				if (typeof buffer.copyToChannel === 'function') buffer.copyToChannel(data, channel, offset);
				else buffer.getChannelData(channel).set(data, offset);
			}
			offset += frames;
		}
		if (offset !== frameCount) throw new Error('The stored audio source frame count does not match its metadata.');
		// Commit the buffer only after checking every owned generation in one snapshot.
		if (generations.size) {
			const current = await this.#options.records.getGenerationFences([...generations.keys()]);
			let index = 0;
			for (const expected of generations.values()) {
				if (!sameStoredSourceIdentity(current[index++], expected)) throw sourceGenerationChangedError();
			}
		}
		return buffer;
	}

	async #assertExpectedSourceCurrent(
		sourceId: string,
		expected: StorageRecord,
		signal?: AbortSignal,
	): Promise<void> {
		throwIfAborted(signal);
		const current = await this.getMetadata(sourceId);
		throwIfAborted(signal);
		if (!sameStoredSourceIdentity(current, expected)) throw sourceGenerationChangedError();
	}

	async #chunk(
		sourceId: string,
		chunkIndex: number,
		ancestors: Set<string>,
		signal?: AbortSignal,
	): Promise<SourcePcmChunk> {
		const source = await this.#options.records.getMetadata(sourceId);
		throwIfAborted(signal);
		if (!source) {
			if (!this.#options.fallback) throw new Error('The requested audio source could not be found.');
			return await this.#options.fallback.chunk(sourceId, chunkIndex, signal ? { signal } : {});
		}
		if (ancestors.has(sourceId)) throw new Error('The immutable source dependency graph contains a cycle.');
		if (chunkIndex >= nonNegativeInteger(source.chunkCount, 0)) {
			throw new RangeError(`Source storage chunk ${chunkIndex} does not exist.`);
		}
		if (source.storage === SAMPLE_BLOCK_SOURCE_STORAGE || isGeneratedMidiSource(source)) {
			const session = await this.openSession(sourceId, { signal, expectedSource: source });
			if (!session) throw new Error('Sample-block source disappeared during reading.');
			try { return await session.chunk(chunkIndex, { signal }); }
			finally { await session.release(); }
		}
		if (source.storage === 'copy-on-write') {
			const replacement = await this.#options.records.chunk(source.sourceToken as string, chunkIndex);
			throwIfAborted(signal);
			return replacement
				? await this.#options.pcm.decodeRecord(replacement, source, signal)
				: await this.#chunk(source.baseSourceId as string, chunkIndex, ancestors.add(sourceId), signal);
		}
		if (source.storage === PCM_CONTAINER_STORAGE_TYPE) {
			return this.#options.opfs.readPcmContainerChunk(
				source,
				chunkIndex,
				this.#options.pcm.decodeRecord.bind(this.#options.pcm),
				signal,
			);
		}
		if (source.storage === 'opfs') {
			return this.#options.opfs.readLegacyChunk(source, chunkIndex, signal);
		}
		const record = await this.#options.records.chunk(source.sourceToken as string, chunkIndex);
		if (!record) throw new Error(`Source storage chunk ${chunkIndex} is missing.`);
		return this.#options.pcm.decodeRecord(record, source, signal);
	}

	async *#chunks(
		sourceId: string,
		generations: Map<string, StorageRecord>,
		signal?: AbortSignal,
		expectedRoot?: StorageRecord,
	): AsyncGenerator<SourcePcmChunk> {
		throwIfAborted(signal);
		const source = await this.#options.records.getMetadata(sourceId);
		throwIfAborted(signal);
		if (!source) {
			const fallback = this.#options.fallback;
			if (!fallback) {
				if (expectedRoot) throw sourceGenerationChangedError();
				throw new Error('The requested audio source could not be found.');
			}
			const expectedSource = expectedRoot && (generations.size ? await fallback.getMetadata(sourceId) : expectedRoot);
			if (expectedRoot && !expectedSource) throw sourceGenerationChangedError();
			const outerFence = expectedSource && !fallback.checksExpectedSource ? expectedSource : undefined;
			if (outerFence) await this.#assertExpectedSourceCurrent(sourceId, outerFence, signal);
			yield* fallback.chunks(sourceId, { signal, expectedSource: expectedSource ?? undefined });
			if (outerFence) await this.#assertExpectedSourceCurrent(sourceId, outerFence, signal);
			return;
		}
		if (generations.has(sourceId)) throw new Error('The immutable source dependency graph contains a cycle.');
		if (expectedRoot && !generations.size && !sameStoredSourceIdentity(source, expectedRoot)) {
			throw sourceGenerationChangedError();
		}
		generations.set(sourceId, source);
		if (source.storage === SAMPLE_BLOCK_SOURCE_STORAGE || isGeneratedMidiSource(source)) {
			const session = await this.openSession(sourceId, { signal, expectedSource: source });
			if (!session) throw new Error('Sample-block source disappeared during reading.');
			try {
				for (let index = 0; index < Number(source.chunkCount); index += 1) yield await session.chunk(index, { signal });
			} finally { await session.release(); }
			return;
		}
		if (source.storage === 'copy-on-write') {
			const replacementIterator = this.#options.records.chunks(source.sourceToken as string)[Symbol.asyncIterator]();
			try {
				let replacement = await replacementIterator.next();
				throwIfAborted(signal);
				for await (const baseChunk of this.#chunks(
					source.baseSourceId as string,
					generations,
					signal,
					expectedRoot,
				)) {
					throwIfAborted(signal);
					if (!replacement.done && replacement.value.index < Number(baseChunk.index)) {
						throw new Error('A derived source replacement points beyond its base source.');
					}
					if (replacement.done || replacement.value.index !== baseChunk.index) {
						yield baseChunk;
						continue;
					}
					const chunk = await this.#options.pcm.decodeRecord(replacement.value, source, signal);
					throwIfAborted(signal);
					yield chunk;
					replacement = await replacementIterator.next();
					throwIfAborted(signal);
				}
				if (!replacement.done) throw new Error('A derived source replacement points beyond its base source.');
			} finally {
				await replacementIterator.return?.(undefined);
			}
			return;
		}
		if (source.storage === PCM_CONTAINER_STORAGE_TYPE) {
			yield* this.#options.opfs.readPcmContainerChunks(
				source,
				this.#options.pcm.decodeRecord.bind(this.#options.pcm),
				{ signal },
			);
			return;
		}
		if (source.storage === 'opfs') {
			for await (const chunk of this.#options.opfs.readLegacyChunks(source, { signal })) {
				throwIfAborted(signal);
				yield chunk;
			}
			return;
		}
		for await (const record of this.#options.records.chunks(source.sourceToken as string)) {
			throwIfAborted(signal);
			const chunk = await this.#options.pcm.decodeRecord(record, source, signal);
			throwIfAborted(signal);
			yield chunk;
		}
	}
}

async function failOpenedSession(
	error: unknown,
	session: SourcePcmReadSession,
): Promise<never> {
	try {
		await session.release();
	} catch (cleanupError) {
		if (error === SESSION_CLEANUP_REASON) throw cleanupError;
		throw new AggregateError(
			[error, cleanupError],
			'Source session opening and cleanup both failed.',
			{ cause: error },
		);
	}
	throw error;
}

function nonNegativeInteger(value: unknown, fallback: number): number {
	const number = Number(value);
	return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}
