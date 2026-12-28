/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import { checkSourceOverridePosition } from './source-overlay-inventory.ts';
import { PCM_CONTAINER_STORAGE_TYPE } from '../wavpack/container.js';
import { PcmStorageCorruptionError } from '../wavpack/pcm.js';
import { sameStoredSourceIdentity, type StorageRecord } from './media-records.ts';
import { isGeneratedMidiSource } from './midi-source.ts';
import type { PcmChunkSelection } from './opfs-repository.ts';
import { assertSourcePcmChunkFrames, verifySourcePcmChunk } from './pcm-chunk-geometry.ts';
import { SAMPLE_BLOCK_SOURCE_STORAGE } from './sample-block-source.ts';
import { sourceGenerationChangedError } from './source-pcm-read-session.ts';
import type {
	SourcePcmChunk, SourcePcmReadSession, SourceReadOptions, SourceReadRepositoryOptions,
} from './source-read-repository.ts';

const throwIfAborted = createAbortGuard('Audio source loading was cancelled.');

interface OrderedSourcePcmOptions extends SourceReadRepositoryOptions {
	readonly generations: Map<string, StorageRecord>;
	readonly signal?: AbortSignal;
	readonly expectedRoot?: StorageRecord;
	openSession(sourceId: string, options: SourceReadOptions): Promise<SourcePcmReadSession | null>;
	assertExpectedSourceCurrent(sourceId: string, expected: StorageRecord, signal?: AbortSignal): Promise<void>;
}

/** Read the physical source once, admitting every COW layer before decoding the winning body. */
export class OrderedSourcePcmReader {
	readonly #options: OrderedSourcePcmOptions;

	constructor(options: OrderedSourcePcmOptions) {
		this.#options = options;
	}

	async *read(sourceId: string, select?: PcmChunkSelection): AsyncGenerator<SourcePcmChunk> {
		const { records, generations, signal, expectedRoot } = this.#options;
		throwIfAborted(signal);
		const source = await records.getMetadata(sourceId);
		throwIfAborted(signal);
		if (!source) {
			yield* this.#fallback(sourceId, select);
			return;
		}
		if (generations.has(sourceId)) throw new Error('The immutable source dependency graph contains a cycle.');
		if (expectedRoot && !generations.size && !sameStoredSourceIdentity(source, expectedRoot)) {
			throw sourceGenerationChangedError();
		}
		generations.set(sourceId, source);
		const extent = new OrderedPcmExtent(source);
		if (source.storage === 'copy-on-write') {
			yield* this.#overlays(source, extent, select);
		} else if (source.storage === SAMPLE_BLOCK_SOURCE_STORAGE || isGeneratedMidiSource(source)) {
			yield* this.#session(sourceId, source, extent, select);
		} else if (source.storage === PCM_CONTAINER_STORAGE_TYPE || source.storage === 'opfs') {
			yield* this.#files(source, extent, select);
		} else {
			yield* this.#indexedChunks(source, extent, select);
		}
		throwIfAborted(signal);
		extent.finish();
	}

	async *#indexedChunks(source: StorageRecord, extent: OrderedPcmExtent, select?: PcmChunkSelection): AsyncGenerator<SourcePcmChunk> {
		const { pcm, records, signal } = this.#options;
		const selective = Boolean(select) && pcm.optimizationMode !== 'speed';
		for await (const record of records.chunkEntries(source.sourceToken as string, selective, signal)) {
			throwIfAborted(signal);
			const index = Number(record.index);
			const frames = Number(record.frames);
			extent.admit(index, frames);
			const chunk = (select && await select(index, frames)) ?? await pcm.decodeRecord(await record.load(signal), source, signal);
			throwIfAborted(signal);
			yield verifySourcePcmChunk(source, index, chunk);
		}
	}

	async *#files(source: StorageRecord, extent: OrderedPcmExtent, select?: PcmChunkSelection): AsyncGenerator<SourcePcmChunk> {
		const { opfs, pcm, signal } = this.#options;
		const chunks = source.storage === 'opfs' ? opfs.readLegacyChunks(source, { signal, select })
			: opfs.readPcmContainerChunks(source, pcm.decodeRecord.bind(pcm), { signal, select });
		for await (const chunk of chunks) {
			const index = Number(chunk.index);
			extent.admit(index, chunk.frames);
			yield verifySourcePcmChunk(source, index, chunk);
		}
	}

	async *#session(
		sourceId: string, source: StorageRecord, extent: OrderedPcmExtent, select?: PcmChunkSelection,
	): AsyncGenerator<SourcePcmChunk> {
		const { signal } = this.#options;
		if (extent.chunkCount === undefined) throw invalidChunkCount();
		const session = await this.#options.openSession(sourceId, { signal, expectedSource: source });
		if (!session) throw sourceGenerationChangedError();
		try {
			const chunkFrames = Number(source.chunkFrames);
			const frameCount = Number(source.frameCount ?? source.frameLength);
			for (let index = 0; index < extent.chunkCount; index += 1) {
				const frames = Math.min(chunkFrames, frameCount - index * chunkFrames);
				extent.admit(index, frames);
				const chunk = (select && await select(index, frames)) ?? await session.chunk(index, { signal });
				yield verifySourcePcmChunk(source, index, chunk);
			}
		} finally { await session.release(); }
	}

	async *#fallback(sourceId: string, select?: PcmChunkSelection): AsyncGenerator<SourcePcmChunk> {
		const { fallback, expectedRoot, generations, signal, assertExpectedSourceCurrent } = this.#options;
		if (!fallback) {
			throw expectedRoot ? sourceGenerationChangedError() : new Error('The requested audio source could not be found.');
		}
		const expectedSource = expectedRoot && (generations.size ? await fallback.getMetadata(sourceId) : expectedRoot);
		throwIfAborted(signal);
		if (expectedRoot && !expectedSource) throw sourceGenerationChangedError();
		const outerFence = expectedSource && !fallback.checksExpectedSource ? expectedSource : undefined;
		if (outerFence) await assertExpectedSourceCurrent(sourceId, outerFence, signal);
		const source = expectedSource ?? {};
		const extent = new OrderedPcmExtent(source);
		for await (const chunk of fallback.chunks(sourceId, { signal, expectedSource: expectedSource ?? undefined })) {
			if (outerFence) await assertExpectedSourceCurrent(sourceId, outerFence, signal);
			throwIfAborted(signal);
			const index = Number(chunk.index);
			extent.admit(index, chunk.frames);
			verifySourcePcmChunk(source, index, chunk);
			const replacement = select && await select(index, chunk.frames);
			if (replacement && expectedSource) await assertExpectedSourceCurrent(sourceId, expectedSource, signal);
			yield replacement ?? chunk;
		}
		if (outerFence) await assertExpectedSourceCurrent(sourceId, outerFence, signal);
		throwIfAborted(signal);
		extent.finish();
	}

	async *#overlays(source: StorageRecord, extent: OrderedPcmExtent, select?: PcmChunkSelection): AsyncGenerator<SourcePcmChunk> {
		const { pcm, records, signal } = this.#options;
		const replacements = records.chunkEntries(source.sourceToken as string, pcm.optimizationMode !== 'speed', signal);
		try {
			let next = await replacements.next();
			throwIfAborted(signal);
			const expectedCount = source.overrideChunkCount === undefined ? undefined : Number(source.overrideChunkCount);
			let matched = false;
			let seen = 0;
			const chunks = this.read(source.baseSourceId as string, async (index, frames) => {
				extent.admit(index, frames);
				if (matched) next = await replacements.next();
				throwIfAborted(signal);
				const record = next.done ? undefined : next.value;
				if (record && record.index < index) throw replacementExtentError();
				if (!record) requireCompleteReplacements(expectedCount, seen);
				matched = record?.index === index;
				checkSourceOverridePosition(source, index, matched);
				if (matched && record) {
					if (Number(record.frames) !== frames) throw new Error('A derived source replacement has the wrong frame count.');
					seen++;
					if (expectedCount !== undefined && seen > expectedCount) {
						throw new Error('A derived source has extra stored replacement chunks.');
					}
				}
				const inherited = select && await select(index, frames);
				if (inherited || !matched || !record) return inherited;
				return pcm.decodeRecord(await record.load(signal), source, signal);
			});
			for await (const chunk of chunks) yield verifySourcePcmChunk(source, Number(chunk.index), chunk);
			if (matched) next = await replacements.next();
			throwIfAborted(signal);
			if (!next.done) throw replacementExtentError();
			requireCompleteReplacements(expectedCount, seen);
		} finally {
			await replacements.return?.(undefined);
		}
	}
}

class OrderedPcmExtent {
	readonly chunkCount: number | undefined;
	readonly #source: StorageRecord;
	readonly #frameCount: number | undefined;
	#index = 0;
	#frames = 0;

	constructor(source: StorageRecord) {
		this.#source = source;
		const total = source.frameCount ?? source.frameLength;
		this.#frameCount = total == null ? undefined : Number(total);
		if (this.#frameCount !== undefined && (!Number.isSafeInteger(this.#frameCount) || this.#frameCount < 0)) throw invalidFrameCount();
		const declaredCount = source.chunkCount == null ? undefined : Number(source.chunkCount);
		const stride = Number(source.chunkFrames);
		const inferredCount = this.#frameCount !== undefined && Number.isSafeInteger(stride) && stride > 0
			? Math.ceil(this.#frameCount / stride) : undefined;
		if (declaredCount !== undefined && (!Number.isSafeInteger(declaredCount) || declaredCount < 0
			|| (inferredCount !== undefined && inferredCount !== declaredCount))) throw invalidChunkCount();
		this.chunkCount = declaredCount ?? inferredCount;
	}

	admit(index: number, frames: number): void {
		if (this.#index >= (this.chunkCount ?? Infinity)) throw invalidChunkCount();
		if (index !== this.#index) {
			throw new PcmStorageCorruptionError('A stored audio source chunk index is out of sequence.', 'PCM_RECORD_GEOMETRY');
		}
		assertSourcePcmChunkFrames(this.#source, index, frames);
		this.#frames += frames;
		if (!Number.isSafeInteger(this.#frames) || this.#frames > (this.#frameCount ?? Infinity)) throw invalidFrameCount();
		this.#index++;
	}

	finish(): void {
		if (this.chunkCount !== undefined && this.#index !== this.chunkCount) throw invalidChunkCount();
		if (this.#frameCount !== undefined && this.#frames !== this.#frameCount) throw invalidFrameCount();
	}
}

function invalidChunkCount(): Error {
	return new PcmStorageCorruptionError('The stored audio source chunk count does not match its metadata.', 'PCM_RECORD_GEOMETRY');
}

function invalidFrameCount(): Error {
	return new PcmStorageCorruptionError('The stored audio source frame count does not match its metadata.', 'PCM_RECORD_GEOMETRY');
}

function requireCompleteReplacements(expected: number | undefined, actual: number): void {
	if (expected !== undefined && actual !== expected) {
		throw new Error('A derived source is missing stored replacement chunks.');
	}
}

function replacementExtentError(): Error {
	return new Error('A derived source replacement points beyond its base source.');
}
