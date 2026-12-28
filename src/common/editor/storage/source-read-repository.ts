/* SPDX-License-Identifier: AGPL-3.0-only */

import { PCM_CONTAINER_STORAGE_TYPE } from '../wavpack/index.js';
import { createAbortGuard } from '../../foundation/abort-error.ts';
import { sameStoredSourceIdentity, type StorageRecord } from './media-records.ts';
import { OwnedSourcePcmReadSessionRepository } from './owned-source-pcm-read-session.ts';
import type { OpfsRepository, PcmChunkSelection } from './opfs-repository.ts';
import { assertSourcePcmChunkFrames, verifySourcePcmChunk } from './pcm-chunk-geometry.ts';
import type { PcmRepository } from './pcm-repository.ts';
import {
	combineSourceReadAbortSignals,
	createSourcePcmReadSession,
	releaseSourcePcmOwners,
	SOURCE_PCM_READ_SESSION_RELEASED_ERROR_NAME,
	sourceGenerationChangedError,
	trackSourcePcmOpening,
	type SourcePcmOpening,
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
	/** PCM reads check the requested generation and owned-source precedence. */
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
	readonly #openings = new Set<SourcePcmOpening>();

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
		return trackSourcePcmOpening(this.#openings, sourceId, abort, opening);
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
				return verifySourcePcmChunk(expected, chunkIndex, chunk);
			},
			release: () => session.release(),
			onRelease: () => {},
		});
	}

	async releaseSessions(sourceIds?: ReadonlySet<string>): Promise<void> {
		const openings = [...this.#openings].filter((opening) => !sourceIds || sourceIds.has(opening.sourceId));
		return releaseSourcePcmOwners(openings, SESSION_CLEANUP_REASON, 'Source PCM read-session cleanup failed.', () => [
			this.#ownedSessions.releaseSessions(sourceIds),
			Promise.resolve().then(() => this.#options.fallback?.releaseSessions?.(sourceIds)),
		]);
	}

	chunks(
		sourceId: string,
		{ signal, expectedSource }: SourceReadOptions = {},
	): AsyncGenerator<SourcePcmChunk> {
		return this.#streamChunks(sourceId, expectedSource && { ...expectedSource }, signal);
	}

	async chunk(sourceId: string, chunkIndex: number, options: SourceReadOptions = {}): Promise<SourcePcmChunk> {
		if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) throw new RangeError('Source chunk index must be a non-negative integer.');
		const { signal, expectedSource } = options;
		throwIfAborted(signal);
		const pinned = expectedSource ? { ...options, expectedSource: { ...expectedSource } } : options;
		const result = await this.#chunk(sourceId, chunkIndex, new Set(), pinned);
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
		await this.#assertOwnedGenerations(generations);
		return buffer;
	}

	async #assertOwnedGenerations(generations: ReadonlyMap<string, StorageRecord>, signal?: AbortSignal): Promise<void> {
		throwIfAborted(signal);
		if (!generations.size) return;
		const current = await this.#options.records.getGenerationFences([...generations.keys()]);
		throwIfAborted(signal);
		let index = 0;
		for (const expected of generations.values()) {
			if (!sameStoredSourceIdentity(current[index++], expected)) throw sourceGenerationChangedError();
		}
	}

	async *#streamChunks(
		sourceId: string, expected?: StorageRecord, signal?: AbortSignal,
	): AsyncGenerator<SourcePcmChunk> {
		const generations = new Map<string, StorageRecord>();
		if (expected) {
			const check = async () => {
				await this.#assertOwnedGenerations(generations, signal);
				return undefined;
			};
			for await (const chunk of this.#chunks(sourceId, generations, signal, expected, check)) {
				await check();
				yield chunk;
			}
			await check();
		} else {
			yield* this.#chunks(sourceId, generations, signal);
		}
		throwIfAborted(signal);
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
		options: SourceReadOptions,
	): Promise<SourcePcmChunk> {
		const { signal, expectedSource, renderStartFrame } = options;
		const source = await this.#options.records.getMetadata(sourceId);
		throwIfAborted(signal);
		if (!source) {
			const fallback = this.#options.fallback;
			if (!fallback) throw missingSourceError(expectedSource);
			const outerFence = fallback.checksExpectedSource ? undefined : expectedSource;
			if (outerFence) await this.#assertExpectedSourceCurrent(sourceId, outerFence, signal);
			const chunk = await fallback.chunk(sourceId, chunkIndex, options);
			if (outerFence) await this.#assertExpectedSourceCurrent(sourceId, outerFence, signal);
			return expectedSource ? verifySourcePcmChunk(expectedSource, chunkIndex, chunk) : chunk;
		}
		if (ancestors.has(sourceId)) throw new Error('The immutable source dependency graph contains a cycle.');
		if (expectedSource && !sameStoredSourceIdentity(source, expectedSource)) throw sourceGenerationChangedError();
		if (chunkIndex >= nonNegativeInteger(source.chunkCount, 0)) {
			throw new RangeError(`Source storage chunk ${chunkIndex} does not exist.`);
		}
		if (expectedSource || source.storage === SAMPLE_BLOCK_SOURCE_STORAGE || isGeneratedMidiSource(source)) {
			const session = await this.openSession(sourceId, { signal, expectedSource: expectedSource ?? source });
			if (!session) throw sourceGenerationChangedError();
			try { return await session.chunk(chunkIndex, { signal, renderStartFrame }); }
			finally { await session.release(); }
		}
		const chunk = await this.#readOwnedPointChunk(sourceId, source, chunkIndex, ancestors, signal);
		return verifySourcePcmChunk(source, chunkIndex, chunk);
	}

	async #readOwnedPointChunk(
		sourceId: string, source: StorageRecord, chunkIndex: number, ancestors: Set<string>, signal?: AbortSignal,
	): Promise<SourcePcmChunk> {
		if (source.storage === 'copy-on-write') {
			const replacement = await this.#options.records.chunk(source.sourceToken as string, chunkIndex, signal);
			throwIfAborted(signal);
			if (!replacement) return this.#chunk(source.baseSourceId as string, chunkIndex, ancestors.add(sourceId), { signal });
			assertSourcePcmChunkFrames(source, chunkIndex, Number(replacement.frames));
			return this.#options.pcm.decodeRecord(replacement, source, signal);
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
		const record = await this.#options.records.chunk(source.sourceToken as string, chunkIndex, signal);
		if (!record) throw new Error(`Source storage chunk ${chunkIndex} is missing.`);
		assertSourcePcmChunkFrames(source, chunkIndex, Number(record.frames));
		return this.#options.pcm.decodeRecord(record, source, signal);
	}

	async *#chunks(
		sourceId: string,
		generations: Map<string, StorageRecord>,
		signal?: AbortSignal,
		expectedRoot?: StorageRecord,
		select?: PcmChunkSelection,
	): AsyncGenerator<SourcePcmChunk> {
		throwIfAborted(signal);
		const source = await this.#options.records.getMetadata(sourceId);
		throwIfAborted(signal);
		if (!source) {
			const fallback = this.#options.fallback;
			if (!fallback) throw missingSourceError(expectedRoot);
			const expectedSource = expectedRoot && (generations.size ? await fallback.getMetadata(sourceId) : expectedRoot);
			if (expectedRoot && !expectedSource) throw sourceGenerationChangedError();
			const outerFence = expectedSource && !fallback.checksExpectedSource ? expectedSource : undefined;
			if (outerFence) await this.#assertExpectedSourceCurrent(sourceId, outerFence, signal);
			for await (const chunk of fallback.chunks(sourceId, { signal, expectedSource: expectedSource ?? undefined })) {
				if (outerFence) await this.#assertExpectedSourceCurrent(sourceId, outerFence, signal);
				throwIfAborted(signal);
				const replacement = select && await select(Number(chunk.index), chunk.frames);
				if (replacement && expectedSource) await this.#assertExpectedSourceCurrent(sourceId, expectedSource, signal);
				yield replacement ?? chunk;
			}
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
			if (!session) throw sourceGenerationChangedError();
			try {
				const chunkFrames = Number(source.chunkFrames);
				const chunkCount = Number(source.chunkCount);
				const frameCount = Number(source.frameCount ?? source.frameLength);
				for (let index = 0; index < chunkCount; index += 1) {
					const frames = Math.min(chunkFrames, frameCount - index * chunkFrames);
					yield (select && await select(index, frames)) ?? await session.chunk(index, { signal });
				}
			} finally { await session.release(); }
			return;
		}
		if (source.storage === 'copy-on-write') {
			const replacementIterator = this.#options.records.chunkEntries(
				source.sourceToken as string, this.#options.pcm.optimizationMode !== 'speed', signal,
			);
			try {
				let replacement = await replacementIterator.next();
				throwIfAborted(signal);
				// Compare each overlay to the base extent before choosing which PCM to read.
				const overrideCount = source.overrideChunkCount === undefined ? undefined : Number(source.overrideChunkCount);
				let matched = false;
				let replacements = 0;
				yield* this.#chunks(source.baseSourceId as string, generations, signal, expectedRoot, async (index, frames) => {
					if (matched) replacement = await replacementIterator.next();
					throwIfAborted(signal);
					const record = replacement.done ? undefined : replacement.value;
					if (record && record.index < index) throw replacementExtentError();
					if (!record) requireCompleteReplacements(overrideCount, replacements);
					matched = record?.index === index;
					if (matched && record) {
						if (Number(record.frames) !== frames) {
							throw new Error('A derived source replacement has the wrong frame count.');
						}
						replacements++;
						if (overrideCount !== undefined && replacements > overrideCount) {
							throw new Error('A derived source has extra stored replacement chunks.');
						}
					}
					const inherited = select && await select(index, frames);
					if (inherited || !matched || !record) return inherited;
					return this.#options.pcm.decodeRecord(await record.load(signal), source, signal);
				});
				if (matched) replacement = await replacementIterator.next();
				throwIfAborted(signal);
				if (!replacement.done) throw replacementExtentError();
				requireCompleteReplacements(overrideCount, replacements);
			} finally {
				await replacementIterator.return?.(undefined);
			}
			return;
		}
		if (source.storage === PCM_CONTAINER_STORAGE_TYPE) {
			yield* this.#options.opfs.readPcmContainerChunks(
				source,
				this.#options.pcm.decodeRecord.bind(this.#options.pcm),
				{ signal, select },
			);
			return;
		}
		if (source.storage === 'opfs') {
			yield* this.#options.opfs.readLegacyChunks(source, { signal, select });
			return;
		}
		const chunkCount = source.chunkCount === undefined ? undefined : Number(source.chunkCount);
		let index = 0;
		const selective = Boolean(select) && this.#options.pcm.optimizationMode !== 'speed';
		for await (const record of this.#options.records.chunkEntries(source.sourceToken as string, selective, signal)) {
			throwIfAborted(signal);
			if (index >= (chunkCount ?? Infinity)) throw invalidStoredChunkCount();
			if (Number(record.index) !== index) throw new Error('A stored audio source chunk index is out of sequence.');
			const frames = Number(record.frames);
			assertSourcePcmChunkFrames(source, index, frames);
			const chunk = (select && await select(index, frames)) ?? await this.#options.pcm.decodeRecord(await record.load(signal), source, signal);
			throwIfAborted(signal);
			verifySourcePcmChunk(source, index, chunk);
			index += 1;
			yield chunk;
		}
		if (chunkCount !== undefined && index !== chunkCount) throw invalidStoredChunkCount();
	}
}

function missingSourceError(expected?: StorageRecord): Error {
	return expected ? sourceGenerationChangedError() : new Error('The requested audio source could not be found.');
}

function invalidStoredChunkCount(): Error {
	return new Error('The stored audio source chunk count does not match its metadata.');
}

function requireCompleteReplacements(expected: number | undefined, actual: number): void {
	if (expected !== undefined && actual !== expected) {
		throw new Error('A derived source is missing stored replacement chunks.');
	}
}

function replacementExtentError(): Error {
	return new Error('A derived source replacement points beyond its base source.');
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
