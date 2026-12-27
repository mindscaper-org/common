/* SPDX-License-Identifier: AGPL-3.0-only */

import { isLinkedPcmMimeType } from '../linked-pcm-file-identity.ts';
import { AUDIO_EDITOR_PCM_CHUNK_FRAMES } from '../pcm-chunks.js';
import { createAbortGuard } from '../../foundation/abort-error.ts';
import { DESKTOP_READ_HARD_LIMIT_BYTES } from '../desktop-read-materialization.ts';
import {
	createAiffBlobPcmChunkReader,
	inspectAiffBlobPcm,
	type AiffPcmDescriptor,
} from '../aiff-pcm-chunk-reader.ts';
import { inspectWavBlobPcm } from '../wav-import.js';
import {
	createWavBlobPcmChunkReader,
	type WavBlobPcmChunkReader,
	type WavBlobPcmSource,
	type WavPcmDescriptor,
} from '../wav-pcm-chunk-reader.ts';
import {
	sameCanonicalLinkedOriginalBinding,
	type LinkedAudioOriginalBinding,
	type LinkedOriginalBinding,
} from './linked-original-binding.ts';
import {
	type LinkedAudioOriginalSource,
	type LinkedOriginalResolver,
} from './linked-original-resolver.ts';
import { createLinkedOriginalRangeBlobSource } from './linked-original-range-blob-source.ts';
import type { LinkedOriginalRepository } from './linked-original-repository.ts';
import { sameStoredSourceIdentity, type StorageRecord } from './media-records.ts';
import type {
	SourcePcmChunk,
	SourcePcmReadSession,
	SourceReadFallback,
	SourceReadOptions,
} from './source-read-repository.ts';
import {
	combineSourceReadAbortSignals,
	createSourcePcmReadSession,
	sourceGenerationChangedError,
} from './source-pcm-read-session.ts';

export const LINKED_AUDIO_ORIGINAL_SOURCE_STORAGE_TYPE = 'linked-audio-original-v1' as const;

export interface LinkedAudioOriginalSourceReaderOptions {
	readonly bindings: LinkedOriginalRepository;
	readonly resolver: LinkedOriginalResolver;
}

type LinkedAudioAliasGroup = readonly [LinkedAudioOriginalBinding, ...LinkedAudioOriginalBinding[]];

interface LinkedAudioReadSession {
	readonly aliases: LinkedAudioAliasGroup;
	readonly requireUnowned: boolean;
	readonly rangeSignals: LinkedAudioRangeSignalScope | null;
	readonly reader: LinkedAudioPcmChunkReader;
	release(): Promise<void>;
}

interface LinkedAudioRangeSignalScope {
	current(): AbortSignal | undefined;
	run<Value>(
		signal: AbortSignal | undefined,
		operation: () => Promise<Value>,
	): Promise<Value>;
}

type LinkedAudioPcmDescriptor = WavPcmDescriptor | AiffPcmDescriptor;
type LinkedAudioPcmChunkReader = WavBlobPcmChunkReader | ReturnType<typeof createAiffBlobPcmChunkReader>;

const NO_PRIMARY_FAILURE = Symbol('no linked-audio read failure');
const SESSION_CLEANUP_REASON = new Error('Linked audio read sessions are being released.');
const throwIfAborted = createAbortGuard('Linked audio source loading was cancelled.');

/** Verified canonical Float32 reads from a bounded, pathless local PCM-container binding. */
export class LinkedAudioOriginalSourceReader implements SourceReadFallback {
	readonly checksExpectedSource = true;
	readonly #options: LinkedAudioOriginalSourceReaderOptions;
	readonly #openings = new Set<Readonly<{
		storageKey: string;
		abort: AbortController;
		promise: Promise<SourcePcmReadSession>;
	}>>();
	readonly #sessions = new Map<SourcePcmReadSession, string>();

	constructor(options: LinkedAudioOriginalSourceReaderOptions) {
		if (!options?.bindings || typeof options.bindings.listByStorageKey !== 'function') {
			throw new TypeError('A linked original binding repository is required.');
		}
		if (!options.resolver || typeof options.resolver.resolve !== 'function'
			|| typeof options.resolver.resolveRange !== 'function') {
			throw new TypeError('A linked original resolver is required.');
		}
		this.#options = options;
	}

	async getMetadata(storageKey: string): Promise<StorageRecord | null> {
		const aliases = await this.#audioAliases(storageKey);
		return aliases ? sourceMetadata(aliases[0]) : null;
	}

	openSession(
		storageKey: string,
		{ signal, expectedSource }: SourceReadOptions = {},
	): Promise<SourcePcmReadSession> {
		const abort = new AbortController();
		const signals = combineSourceReadAbortSignals(abort.signal, signal);
		const opening = Promise.resolve().then(async () => {
			const state = await this.#startRead(storageKey, signals.signal, expectedSource);
			try {
				throwIfAborted(signals.signal);
			} catch (error) {
				return failReadSessionStart(error, state.release);
			}
			const session = createSourcePcmReadSession({
				readChunk: (chunkIndex, readSignal) => this.#readChunk(state, chunkIndex, readSignal),
				release: state.release,
				onRelease: () => { this.#sessions.delete(session); },
			});
			this.#sessions.set(session, storageKey);
			return session;
		}).finally(signals.dispose);
		const record = Object.freeze({ storageKey, abort, promise: opening });
		this.#openings.add(record);
		void opening.then(
			() => { this.#openings.delete(record); },
			() => { this.#openings.delete(record); },
		);
		return opening;
	}

	async releaseSessions(sourceIds?: ReadonlySet<string>): Promise<void> {
		const openings = [...this.#openings].filter((opening) => !sourceIds || sourceIds.has(opening.storageKey));
		const sessions = [...this.#sessions].filter(([, storageKey]) => !sourceIds || sourceIds.has(storageKey));
		for (const opening of openings) opening.abort.abort(SESSION_CLEANUP_REASON);
		const results = await Promise.allSettled([
			...openings.map((opening) => opening.promise),
			...sessions.map(([session]) => Promise.resolve(session.release())),
		]);
		const failures = results
			.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
			.filter((result) => result.reason !== SESSION_CLEANUP_REASON)
			.map((result) => result.reason as unknown);
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) {
			throw new AggregateError(failures, 'Linked audio read-session cleanup failed.');
		}
	}

	async chunk(
		storageKey: string,
		chunkIndex: number,
		{ signal }: SourceReadOptions = {},
	): Promise<SourcePcmChunk> {
		if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) {
			throw new RangeError('Source chunk index must be a non-negative integer.');
		}
		const session = await this.#startRead(storageKey, signal);
		let primaryFailure: unknown = NO_PRIMARY_FAILURE;
		try {
			return await this.#readChunk(session, chunkIndex, signal);
		} catch (error) {
			primaryFailure = error;
			throw error;
		} finally {
			await releaseReadSession(session.release, primaryFailure);
		}
	}

	async *chunks(
		storageKey: string,
		{ signal, expectedSource }: SourceReadOptions = {},
	): AsyncGenerator<SourcePcmChunk> {
		const session = await this.#startRead(storageKey, signal, expectedSource);
		let primaryFailure: unknown = NO_PRIMARY_FAILURE;
		try {
			for (let index = 0; index < session.reader.chunkCount; index += 1) {
				yield await this.#readChunk(session, index, signal);
			}
		} catch (error) {
			primaryFailure = error;
			throw error;
		} finally {
			await releaseReadSession(session.release, primaryFailure);
		}
	}

	async #startRead(
		storageKey: string,
		signal?: AbortSignal,
		expectedSource?: StorageRecord,
	): Promise<LinkedAudioReadSession> {
		throwIfAborted(signal);
		const requireUnowned = Boolean(expectedSource);
		const aliases = await this.#audioAliases(storageKey, requireUnowned);
		throwIfAborted(signal);
		if (expectedSource && !sameStoredSourceIdentity(aliases ? sourceMetadata(aliases[0]) : null, expectedSource)) {
			throw sourceGenerationChangedError();
		}
		if (!aliases) throw new Error('The requested audio source could not be found.');
		const binding = aliases[0];
		const source = sourceFromBinding(binding);
		const options = { signal };
		const resolved = await this.#options.resolver.resolveRange(binding.projectId, source, options)
			?? await this.#options.resolver.resolve(binding.projectId, source, options);
		const ranged = resolved && 'source' in resolved;
		const release = ranged ? resolved.release : noOpRelease;
		try {
			if (!resolved || !sameCanonicalLinkedOriginalBinding(resolved.binding, binding)) {
				throw new Error('The linked audio original binding changed during resolution.');
			}
			const rangeSignals = ranged ? createRangeSignalScope() : null;
			const pcmSource = ranged
				? createLinkedOriginalRangeBlobSource(resolved.source, rangeSignals?.current)
				: resolved.blob;
			if (pcmSource.type !== binding.mimeType) {
				throw new Error('The linked audio original MIME type changed during resolution.');
			}
			const inspect = () => inspectLinkedAudio(pcmSource, binding.mimeType, signal);
			const descriptor = await (rangeSignals ? rangeSignals.run(signal, inspect) : inspect());
			assertCanonicalGeometry(binding, descriptor);
			const reader = createLinkedAudioPcmChunkReader(pcmSource, descriptor, binding.sourceShape.chunkFrames);
			await this.#assertAliasesCurrent(aliases, requireUnowned, signal);
			return Object.freeze({ aliases, requireUnowned, rangeSignals, reader, release });
		} catch (error) {
			if (ranged) return failReadSessionStart(error, release);
			throw error;
		}
	}

	async #readChunk(
		session: LinkedAudioReadSession,
		chunkIndex: number,
		signal?: AbortSignal,
	): Promise<SourcePcmChunk> {
		await this.#assertAliasesCurrent(session.aliases, session.requireUnowned, signal);
		const read = () => preserveCancellation<SourcePcmChunk>(
			() => session.reader.readChunk(chunkIndex, signal ? { signal } : {}),
			signal,
		);
		const chunk = session.rangeSignals
			? await session.rangeSignals.run(signal, read)
			: await read();
		await this.#assertAliasesCurrent(session.aliases, session.requireUnowned, signal);
		return Object.freeze({
			index: chunk.index,
			frames: chunk.frames,
			channels: chunk.channels,
		});
	}

	async #audioAliases(storageKey: string, requireUnowned = false): Promise<LinkedAudioAliasGroup | null> {
		const aliases = await this.#options.bindings.listByStorageKey(storageKey, requireUnowned);
		const binding = aliases?.[0];
		// The repository admits exact alias groups, including one shared media kind.
		if (binding?.kind !== 'audio') return null;
		assertMaterializedBinding(binding);
		return aliases as LinkedAudioAliasGroup;
	}

	async #assertAliasesCurrent(
		expected: LinkedAudioAliasGroup,
		requireUnowned: boolean,
		signal?: AbortSignal,
	): Promise<void> {
		throwIfAborted(signal);
		const binding = expected[0];
		const current = await this.#options.bindings.listByStorageKey(binding.storageKey, requireUnowned);
		throwIfAborted(signal);
		if (!current) throw sourceGenerationChangedError();
		if (!sameAliases(current, expected)) {
			if (!current.some((alias) => sameCanonicalLinkedOriginalBinding(alias, binding))) {
				throw new Error('The linked audio original binding changed during resolution.');
			}
			throw new Error('The linked audio original alias group changed during resolution.');
		}
	}
}

function inspectLinkedAudio(
	source: WavBlobPcmSource,
	mimeType: string,
	signal?: AbortSignal,
): Promise<LinkedAudioPcmDescriptor> {
	return preserveCancellation<LinkedAudioPcmDescriptor>(() => (
		mimeType === 'audio/aiff' ? inspectAiffBlobPcm(source, { signal }) : inspectWavBlobPcm(source, { signal })
	), signal);
}

function createLinkedAudioPcmChunkReader(
	source: WavBlobPcmSource,
	descriptor: LinkedAudioPcmDescriptor,
	chunkFrames: number,
): LinkedAudioPcmChunkReader {
	return descriptor.container === 'wav'
		? createWavBlobPcmChunkReader(source, { descriptor, chunkFrames })
		: createAiffBlobPcmChunkReader(source, { descriptor, chunkFrames });
}

async function preserveCancellation<Value>(
	operation: () => Promise<Value>,
	signal?: AbortSignal,
): Promise<Value> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof Error && error.name === 'AbortError') throwIfAborted(signal);
		throw error;
	}
}

async function failReadSessionStart(
	error: unknown,
	release: () => Promise<void>,
): Promise<never> {
	try {
		await release();
	} catch (cleanupError) {
		throw new AggregateError(
			[error, cleanupError],
			'Linked audio range setup and cleanup both failed.',
			{ cause: error },
		);
	}
	throw error;
}

async function releaseReadSession(
	release: () => Promise<void>,
	primaryFailure: unknown,
): Promise<void> {
	try {
		await release();
	} catch (cleanupError) {
		if (primaryFailure !== NO_PRIMARY_FAILURE) {
			throw new AggregateError(
				[primaryFailure, cleanupError],
				'Linked audio range reading and cleanup both failed.',
				{ cause: primaryFailure },
			);
		}
		throw cleanupError;
	}
}

function noOpRelease(): Promise<void> {
	return Promise.resolve();
}

function createRangeSignalScope(): LinkedAudioRangeSignalScope {
	let active = false;
	let activeSignal: AbortSignal | undefined;
	return Object.freeze({
		current: () => activeSignal,
		async run<Value>(
			signal: AbortSignal | undefined,
			operation: () => Promise<Value>,
		): Promise<Value> {
			if (active) throw new Error('Linked audio range reads must be serialized.');
			active = true;
			activeSignal = signal;
			try {
				return await operation();
			} finally {
				active = false;
				activeSignal = undefined;
			}
		},
	});
}

function sourceMetadata(binding: LinkedAudioOriginalBinding): StorageRecord {
	const shape = binding.sourceShape;
	return Object.freeze({
		id: binding.storageKey,
		sourceId: binding.storageKey,
		storage: LINKED_AUDIO_ORIGINAL_SOURCE_STORAGE_TYPE,
		sourceToken: `linked-audio-v1:${binding.locatorRevision}:${binding.sha256}`,
		baseSourceId: null,
		path: null,
		committedAt: binding.boundAt,
		kind: 'audio',
		mimeType: binding.mimeType,
		size: binding.byteLength,
		sha256: binding.sha256,
		frameCount: shape.frameCount,
		frameLength: shape.frameCount,
		channelCount: shape.channelCount,
		sampleRate: shape.sampleRate,
		originalSampleRate: shape.originalSampleRate,
		sampleFormat: shape.sampleFormat,
		chunkFrames: shape.chunkFrames,
		chunkCount: Math.ceil(shape.frameCount / shape.chunkFrames),
	});
}

function sourceFromBinding(binding: LinkedAudioOriginalBinding): LinkedAudioOriginalSource {
	return Object.freeze({
		kind: 'audio',
		id: binding.sourceId,
		storageKey: binding.storageKey,
		mimeType: binding.mimeType,
		...binding.sourceShape,
	});
}

function assertMaterializedBinding(binding: LinkedAudioOriginalBinding): void {
	if (!isLinkedPcmMimeType(binding.mimeType)) {
		throw new TypeError('Linked audio fallback requires a supported PCM MIME type.');
	}
	if (binding.byteLength > DESKTOP_READ_HARD_LIMIT_BYTES) {
		throw new RangeError('Linked audio original exceeds its materialized read limit.');
	}
	if (binding.sourceShape.chunkFrames > AUDIO_EDITOR_PCM_CHUNK_FRAMES) {
		throw new RangeError('Linked audio original chunk geometry exceeds its canonical limit.');
	}
}

function assertCanonicalGeometry(
	binding: LinkedAudioOriginalBinding,
	descriptor: LinkedAudioPcmDescriptor,
): void {
	const shape = binding.sourceShape;
	if (descriptor.sourceByteLength !== binding.byteLength
		|| descriptor.frameCount !== shape.frameCount
		|| descriptor.channelCount !== shape.channelCount
		|| descriptor.sampleRate !== shape.sampleRate
		|| descriptor.sampleRate !== shape.originalSampleRate) {
		throw new Error('The linked WAV or AIFF PCM geometry does not match its canonical project source.');
	}
}

function sameAliases(
	current: readonly LinkedOriginalBinding[],
	expected: readonly LinkedAudioOriginalBinding[],
): boolean {
	return current.length === expected.length
		&& expected.every((binding, index) => sameCanonicalLinkedOriginalBinding(current[index]!, binding));
}
