/* SPDX-License-Identifier: AGPL-3.0-only */

import { createPlanarPcmChunkCoalescer } from '../../../pcm-chunks.js';
import { createStableId } from '../../../stable-id.js';
import { isOpfsPcmStorage, sameStoredSourceIdentity, type StorageRecord } from '../../../storage/media-records.ts';
import type { SourcePcmReadSession, SourceReadOptions } from '../../../storage/source-read-repository.ts';
import type { OwnedAudioSourceWriter } from '../../../storage/source-write-repository.ts';
import type { TrimMediaPlan, TrimMediaRetainedRun, TrimMediaSourcePlan } from '../../../trim-media-plan.ts';
import { createImportedAudioContentIdentityWriter } from '../../import/imported-audio-content-identity.ts';
import { authoredExternalTrimSource, isRecord, managedTrimPcmSourceIds, projectTrimRecords } from './trim-media-pcm-admission.ts';

export interface TrimPcmStore {
	beginSourceWrite(key: string, metadata: Readonly<Record<string, unknown>>): Promise<OwnedAudioSourceWriter>;
	getSourceMetadata(key: string): Promise<unknown>;
	openSourceReadSession(key: string, options: SourceReadOptions): Promise<SourcePcmReadSession | null>;
	getLinkedOriginalBinding(projectId: string, sourceId: string): Promise<unknown>;
	discardSourceIfCurrent(source: StorageRecord): Promise<boolean>;
}

interface TrimPcmCandidate {
	readonly id: string;
	readonly original: StorageRecord;
	readonly replacement: StorageRecord;
}

type Data = Readonly<Record<string, unknown>>;

/** Stage exact PCM under fresh keys while retaining both the old media and the removal receipts. */
export async function prepareTrimManagedPcm(project: Data, plan: TrimMediaPlan, store: TrimPcmStore,
	assertCurrent: () => void, signal?: AbortSignal) {
	const ready = () => { signal?.throwIfAborted(); assertCurrent(); };
	const projectId = String(project.id ?? '');
	const supported = new Set<string>();
	const linked = new Set<string>();
	const sources = new Map(projectTrimRecords(project.sources).map(source => [String(source.id), source]));
	const qualified = managedTrimPcmSourceIds(project, plan.sources);
	for (const source of sources.values()) {
		const id = String(source.id);
		if (source.kind === 'audio' && authoredExternalTrimSource(source)) linked.add(id);
	}
	for (const id of qualified) {
		const source = sources.get(id)!;
		ready();
		if (await hasLinkedBinding(id, String(source.storageKey))) linked.add(id);
		else supported.add(id);
		ready();
	}
	const candidates = new Map<string, TrimPcmCandidate>();

	return { supported, linked, write, canRebind, discard, discardUnused };

	async function hasLinkedBinding(id: string, key: string): Promise<boolean> {
		return Boolean(await store.getLinkedOriginalBinding(projectId, id)
			|| (key !== id && await store.getLinkedOriginalBinding(projectId, key)));
	}

	async function write(sourcePlan: TrimMediaSourcePlan, runs: readonly TrimMediaRetainedRun[]) {
		const sourceId = sourcePlan.sourceId;
		const source = sources.get(sourceId)!;
		const key = String(source.storageKey);
		const run = runs[0]!;
		const original = pcmRecord(await store.getSourceMetadata(key), key);
		const geometry = {
			sampleRate: Number(source.sampleRate), channelCount: Number(source.channelCount),
			frameCount: sourcePlan.frameCount, chunkFrames: Number(source.chunkFrames),
		};
		ready();
		if (!original || !sameGeometry(original, geometry) || await hasLinkedBinding(sourceId, key)) {
			throw new Error('The trim requires the exact managed PCM source.');
		}
		const input = await store.openSourceReadSession(key, { expectedSource: original, signal });
		if (!input) throw new Error('The managed PCM source could not be opened.');
		const outputKey = createStableId('trimmed-audio');
		try {
			return await withTrimCleanup(async () => {
				ready();
				const writer = await store.beginSourceWrite(outputKey, {
					sampleRate: geometry.sampleRate, channelCount: geometry.channelCount, chunkFrames: geometry.chunkFrames,
					requirePersistentPcm: true,
				});
				const identified = createImportedAudioContentIdentityWriter(writer, geometry.chunkFrames);
				const frameCount = run.endFrame - run.startFrame;
				try {
					await streamRetainedPcm(input, geometry, run, ready, channels => identified.write(channels, { signal }), signal);
					ready();
					const receipt = await identified.commit({}, { signal, ifAbsent: true });
					const replacement = pcmRecord(receipt, outputKey);
					if (!replacement || replacement.sourceToken !== writer.stageReceipt.sourceToken) {
						throw new Error('The trimmed PCM did not return its write generation.');
					}
					candidates.set(outputKey, { id: sourceId, original, replacement });
					const identity = identified.contentIdentity(frameCount);
					if (!sameGeometry(replacement, { ...geometry, frameCount })) {
						throw new Error('Trimmed PCM geometry differs from the planned source interval.');
					}
					ready();
					const output = await store.openSourceReadSession(outputKey, { expectedSource: replacement, signal });
					if (!output) throw new Error('The trimmed PCM could not be verified.');
					await withTrimCleanup(async () => {
						let index = 0;
						await streamRetainedPcm(input, geometry, run, ready, async expected => {
							const actual = await output.chunk(index++, { signal });
							ready();
							if (actual.frames !== expected[0]?.length || actual.channels.length !== expected.length
								|| expected.some((lane, channel) => !equalSamples(lane, actual.channels[channel]!))) {
								throw new Error('Trimmed PCM did not preserve the exact source samples.');
							}
						}, signal);
					}, () => output.release());
					return { storageKey: outputKey, frameCount, ...identity };
				} catch (error) {
					return await withTrimCleanup(() => { throw error; }, () => identified.abort(error));
				}
			}, () => input.release());
		} catch (error) {
			return await withTrimCleanup(() => { throw error; }, () => discard(outputKey));
		}
	}

	async function canRebind(key: string): Promise<boolean> {
		const candidate = candidates.get(key);
		if (!candidate) return true;
		const originalKey = String(candidate.original.id);
		const current = await store.getSourceMetadata(originalKey);
		const replacement = await store.getSourceMetadata(key);
		const external = await hasLinkedBinding(candidate.id, originalKey);
		ready();
		return !external && sameStoredSourceIdentity(pcmRecord(current, originalKey), candidate.original)
			&& sameStoredSourceIdentity(pcmRecord(replacement, key), candidate.replacement);
	}

	async function discard(key: string): Promise<void> {
		const candidate = candidates.get(key);
		if (!candidate) return;
		await store.discardSourceIfCurrent(candidate.replacement);
		candidates.delete(key);
	}

	async function discardUnused(kept: ReadonlySet<string> = new Set()): Promise<void> {
		const failures = await Promise.allSettled([...candidates.keys()].filter(key => !kept.has(key)).map(discard));
		const errors = failures.flatMap(entry => entry.status === 'rejected' ? [entry.reason as unknown] : []);
		if (errors.length) throw new AggregateError(errors, 'Trimmed audio cleanup failed.', { cause: errors[0] });
	}
}

interface PcmGeometry {
	readonly frameCount: number;
	readonly sampleRate: number;
	readonly channelCount: number;
	readonly chunkFrames: number;
}

function pcmRecord(value: unknown, key: string): StorageRecord | null {
	if (!isRecord(value) || value.id !== key || typeof value.sourceToken !== 'string' || value.baseSourceId != null
		|| (value.storage !== 'indexeddb-chunks' && !isOpfsPcmStorage(value.storage))) return null;
	return value as StorageRecord;
}

function sameGeometry(record: StorageRecord, geometry: PcmGeometry): boolean {
	return record.frameCount === geometry.frameCount && record.sampleRate === geometry.sampleRate
		&& record.channelCount === geometry.channelCount && record.chunkFrames === geometry.chunkFrames
		&& record.chunkCount === Math.ceil(geometry.frameCount / geometry.chunkFrames);
}

async function streamRetainedPcm(input: SourcePcmReadSession, geometry: PcmGeometry, run: TrimMediaRetainedRun,
	ready: () => void, onChunk: (channels: Float32Array[]) => Promise<void>, signal?: AbortSignal): Promise<void> {
	const { chunkFrames } = geometry;
	const packets = createPlanarPcmChunkCoalescer({ chunkFrames, signal, onChunk });
	for (let index = Math.floor(run.startFrame / chunkFrames); index < Math.ceil(run.endFrame / chunkFrames); index += 1) {
		ready();
		const chunk = await input.chunk(index, { signal });
		const start = index * chunkFrames;
		const expectedFrames = Math.min(chunkFrames, geometry.frameCount - start);
		if (chunk.frames !== expectedFrames || chunk.channels.length !== geometry.channelCount
			|| chunk.channels.some(channel => channel.length !== expectedFrames)) {
			throw new Error('The retained PCM does not match the stored source geometry.');
		}
		const from = Math.max(0, run.startFrame - start);
		const to = Math.min(chunk.frames, run.endFrame - start);
		ready();
		await packets.write(chunk.channels.map(channel => channel.subarray(from, to)));
	}
	await packets.finalize();
	ready();
}

function equalSamples(left: Float32Array, right: Float32Array): boolean {
	if (left.length !== right.length) return false;
	const target = new Uint32Array(right.buffer, right.byteOffset, right.length);
	return new Uint32Array(left.buffer, left.byteOffset, left.length).every((bits, index) => bits === target[index]);
}

export async function withTrimCleanup<T>(operation: () => Promise<T> | T, cleanup: () => Promise<void>): Promise<T> {
	let result: T;
	try { result = await operation(); }
	catch (error) {
		try { await cleanup(); } catch (cleanupError) { throw trimCleanupFailure(error, cleanupError); }
		throw error;
	}
	await cleanup();
	return result;
}

function trimCleanupFailure(error: unknown, cleanupError: unknown): AggregateError {
	return new AggregateError([error, cleanupError], 'Media trimming and its cleanup did not both complete.', { cause: error });
}
