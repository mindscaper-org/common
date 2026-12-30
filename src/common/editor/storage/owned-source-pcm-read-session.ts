/* SPDX-License-Identifier: AGPL-3.0-only */

import { PCM_CONTAINER_STORAGE_TYPE } from '../wavpack/index.js';
import { createAbortGuard } from '../../foundation/abort-error.ts';
import {
	sameStoredSourceIdentity,
	type StorageRecord,
} from './media-records.ts';
import type { OpfsRepository } from './opfs-repository.ts';
import type { OpfsPcmReadView } from './opfs-pcm-read-view.ts';
import { assertSourcePcmChunkFrames, verifySourcePcmChunk } from './pcm-chunk-geometry.ts';
import type { PcmRepository } from './pcm-repository.ts';
import {
	combineSourceReadAbortSignals,
	createSourcePcmReadSession,
	releaseSourcePcmOwners,
	sourceGenerationChangedError,
	trackSourcePcmOpening,
	type SourcePcmOpening,
} from './source-pcm-read-session.ts';
import type {
	SourcePcmChunk,
	SourcePcmReadSession,
	SourceReadOptions,
} from './source-read-repository.ts';
import type { SourceRecordRepository } from './source-record-repository.ts';
import { assertSampleBlockBacking, SAMPLE_BLOCK_SOURCE_STORAGE } from './sample-block-source.ts';
import type { SampleBlockSourceReader } from './sample-block-source-reader.ts';
import { isGeneratedMidiSource } from './midi-source.ts';
import { MidiSourceRuntime, type MidiPcmReadView } from './midi-source-runtime.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';
import { isNonEmptyString } from '../../foundation/scalar-admission.ts';

export const OWNED_SOURCE_PCM_MAXIMUM_DEPENDENCY_COUNT = 4_094;

const SESSION_CLEANUP_REASON = new Error('Owned source PCM read sessions are being released.');
const throwIfAborted = createAbortGuard('Owned source PCM reading was cancelled.');

export interface OwnedSourcePcmReadSessionRepositoryOptions {
	readonly records: SourceRecordRepository;
	readonly pcm: PcmRepository;
	readonly opfs: OpfsRepository;
	/** Lower-only test seam. */
	readonly maximumDependencyCount?: number;
}

interface OwnedSourceGeneration {
	readonly sources: readonly StorageRecord[];
	readonly sourceIds: readonly string[];
	readonly overlays: readonly StorageRecord[];
	readonly overlayTokens: readonly string[];
}

/** Exact-generation sessions over owned PCM and their linear copy-on-write ancestry. */
export class OwnedSourcePcmReadSessionRepository {
	readonly #midi = new MidiSourceRuntime();
	readonly #options: OwnedSourcePcmReadSessionRepositoryOptions;
	readonly #maximumDependencyCount: number;
	readonly #openings = new Set<SourcePcmOpening>();
	readonly #sessions = new Map<SourcePcmReadSession, string>();

	constructor(options: OwnedSourcePcmReadSessionRepositoryOptions) {
		this.#options = options;
		this.#maximumDependencyCount = maximumDependencyCount(options.maximumDependencyCount);
	}

	openSession(
		sourceId: string,
		options: SourceReadOptions = {},
	): Promise<SourcePcmReadSession | null> {
		const abort = new AbortController();
		const signals = combineSourceReadAbortSignals(abort.signal, options.signal);
		const opening = Promise.resolve().then(async () => {
			const generation = await this.#captureGeneration(
				sourceId,
				options.expectedSource,
				signals.signal,
			);
			if (!generation) return null;
			throwIfAborted(signals.signal);
			const physical = generation.sources.at(-1)!;
			const base = generation.sources[generation.overlays.length]!;
			const sampleBlockModule = base.storage === SAMPLE_BLOCK_SOURCE_STORAGE
				? await import('./sample-block-source-reader.ts') : null;
			throwIfAborted(signals.signal);
			const sampleBlocks = sampleBlockModule?.prepareSampleBlockSourceReader(base, physical) ?? null;
			const view = isGeneratedMidiSource(physical) ? this.#midi.open(physical) : physical.storage === PCM_CONTAINER_STORAGE_TYPE && typeof this.#options.opfs.openPcmContainerReadView === 'function'
				? await this.#options.opfs.openPcmContainerReadView(physical, this.#options.pcm.decodeRecord.bind(this.#options.pcm), signals.signal) : null;
			try {
				throwIfAborted(signals.signal);
				if (view) await this.#assertGenerationCurrent(generation, signals.signal);
			} catch (error) {
				try { await view?.release(); }
				catch (cleanup) { throw new AggregateError([error, cleanup], 'Owned PCM session admission and cleanup both failed.', { cause: cleanup }); }
				throw error;
			}
			const session = createSourcePcmReadSession({
				maximumConcurrentReads: generation.sources.length === 1 ? view?.maximumConcurrentReads : 1,
				readChunk: (chunkIndex, signal, context) => this.#readChunk(generation, chunkIndex, view, sampleBlocks, signal, context?.renderStartFrame),
				release: () => view?.release() ?? noOpRelease(),
				onRelease: () => { this.#sessions.delete(session); },
			});
			this.#sessions.set(session, sourceId);
			return session;
		}).finally(signals.dispose);
		return trackSourcePcmOpening(this.#openings, sourceId, abort, opening);
	}

	async releaseSessions(sourceIds?: ReadonlySet<string>): Promise<void> {
		const openings = [...this.#openings].filter((opening) => !sourceIds || sourceIds.has(opening.sourceId));
		// A provider may reopen while an aborted admission is still settling.
		// Retire only the sessions owned when this cleanup started.
		const sessions = [...this.#sessions].filter(([, sourceId]) => !sourceIds || sourceIds.has(sourceId));
		return releaseSourcePcmOwners(openings, SESSION_CLEANUP_REASON, 'Owned source PCM read-session cleanup failed.', () => [
			...sessions.map(([session]) => session.release()),
			this.#midi.release(sourceIds),
		]);
	}

	async #captureGeneration(
		sourceId: string,
		expectedSource: StorageRecord | undefined,
		signal: AbortSignal,
	): Promise<OwnedSourceGeneration | null> {
		const rootId = nonEmptySourceId(sourceId);
		const sources: StorageRecord[] = [];
		const seen = new Set<string>();
		let currentId = rootId;
		while (true) {
			throwIfAborted(signal);
			if (seen.has(currentId)) {
				throw new Error('The immutable source dependency graph contains a cycle.');
			}
			if (sources.length >= this.#maximumDependencyCount) {
				throw new RangeError(
					`An owned PCM read session cannot exceed ${this.#maximumDependencyCount} source generations.`,
				);
			}
			seen.add(currentId);
			const source = await this.#options.records.getMetadata(currentId);
			throwIfAborted(signal);
			if (!source) {
				if (!sources.length) return null;
				throw new Error(`Copy-on-write source dependency ${currentId} is missing.`);
			}
			if (source.id !== currentId) {
				throw new Error('Owned source metadata does not match its requested identity.');
			}
			if (sources.at(-1)?.storage === SAMPLE_BLOCK_SOURCE_STORAGE) assertSampleBlockBacking(source);
			sources.push(source);
			if (sources.length === 1 && expectedSource
				&& !sameStoredSourceIdentity(source, expectedSource)) {
				throw sourceGenerationChangedError();
			}
			if (source.storage !== 'copy-on-write' && source.storage !== SAMPLE_BLOCK_SOURCE_STORAGE) break;
			currentId = nonEmptyBaseSourceId(source.baseSourceId);
		}
		const snapshot = { sources: Object.freeze(sources), sourceIds: [...seen] };
		await this.#assertGenerationCurrent(snapshot, signal);
		const overlays = sources.filter((source) => source.storage === 'copy-on-write');
		const overlayTokens = overlays.map((source) => nonEmptySourceToken(source.sourceToken));
		return { ...snapshot, overlays, overlayTokens };
	}

	async #readChunk(
		generation: OwnedSourceGeneration,
		chunkIndex: number,
		view: OpfsPcmReadView | MidiPcmReadView | null,
		sampleBlocks: SampleBlockSourceReader | null,
		signal?: AbortSignal,
		renderStartFrame?: number,
	): Promise<SourcePcmChunk> {
		const { sources, overlays, overlayTokens } = generation;
		const root = sources[0];
		// Derived audio edits require their canonical base PCM, even during live playback.
		if (sources.length > 1) renderStartFrame = undefined;
		if (!root || chunkIndex >= nonNegativeInteger(root.chunkCount, 0)) {
			throw new RangeError(`Source storage chunk ${chunkIndex} does not exist.`);
		}
		await this.#assertGenerationCurrent(generation, signal);
		const physical = sources.at(-1)!;
		const found = overlayTokens.length ? await this.#options.records.firstChunk(overlayTokens, chunkIndex, signal, overlays) : null;
		throwIfAborted(signal);
		if (found) assertSourcePcmChunkFrames(root, chunkIndex, Number(found.record.frames));
		const chunk = found ? await this.#options.pcm.decodeRecord(found.record, overlays[found.ownerIndex]!, signal)
			: sampleBlocks
			? await sampleBlocks(chunkIndex, (index) => this.#readPhysicalChunk(physical, index, signal, view), signal)
			: await this.#readPhysicalChunk(physical, chunkIndex, signal, view, renderStartFrame);
		throwIfAborted(signal);
		await this.#assertGenerationCurrent(generation, signal);
		return verifySourcePcmChunk(root, chunkIndex, chunk);
	}

	async #readPhysicalChunk(
		source: StorageRecord,
		chunkIndex: number,
		signal?: AbortSignal,
		view: OpfsPcmReadView | MidiPcmReadView | null = null,
		renderStartFrame?: number,
	): Promise<SourcePcmChunk> {
		if (isGeneratedMidiSource(source) && view) return (view as MidiPcmReadView).chunk(chunkIndex, signal, renderStartFrame);
		if (source.storage === PCM_CONTAINER_STORAGE_TYPE) {
			if (view) return view.chunk(chunkIndex, signal);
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
		const record = await this.#options.records.chunk(
			nonEmptySourceToken(source.sourceToken),
			chunkIndex, signal,
		);
		throwIfAborted(signal);
		if (!record) throw new Error(`Source storage chunk ${chunkIndex} is missing.`);
		assertSourcePcmChunkFrames(source, chunkIndex, Number(record.frames));
		return this.#options.pcm.decodeRecord(record, source, signal);
	}

	async #assertGenerationCurrent(
		{ sources, sourceIds }: Pick<OwnedSourceGeneration, 'sources' | 'sourceIds'>,
		signal?: AbortSignal,
	): Promise<void> {
		throwIfAborted(signal);
		const current = await this.#options.records.getGenerationFences(sourceIds);
		throwIfAborted(signal);
		for (let index = 0; index < sources.length; index += 1) {
			if (!sameStoredSourceIdentity(current[index], sources[index])) throw sourceGenerationChangedError();
		}
	}
}

function noOpRelease(): Promise<void> {
	return Promise.resolve();
}

function maximumDependencyCount(value: unknown): number {
	if (value === undefined) return OWNED_SOURCE_PCM_MAXIMUM_DEPENDENCY_COUNT;
	if (!isSafeIntegerInRange(value, 1)
		|| Number(value) > OWNED_SOURCE_PCM_MAXIMUM_DEPENDENCY_COUNT) {
		throw new RangeError(
			`Owned source PCM dependency limit must be between 1 and ${OWNED_SOURCE_PCM_MAXIMUM_DEPENDENCY_COUNT}.`,
		);
	}
	return Number(value);
}

function nonEmptySourceId(value: unknown): string {
	if (!isNonEmptyString(value)) throw new TypeError('A source id is required.');
	return value;
}

function nonEmptyBaseSourceId(value: unknown): string {
	if (!isNonEmptyString(value)) {
		throw new Error('A copy-on-write source has no immutable base source.');
	}
	return value;
}

function nonEmptySourceToken(value: unknown): string {
	if (!isNonEmptyString(value)) throw new Error('Owned source metadata has no storage token.');
	return value;
}

function nonNegativeInteger(value: unknown, fallback: number): number {
	const number = Number(value);
	return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}
