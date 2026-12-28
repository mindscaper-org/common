/* SPDX-License-Identifier: AGPL-3.0-only */

import { sameStoredSourceIdentity, type StorageRecord } from '../../src/common/editor/storage/media-records.ts';
import { SourceWriteRepository } from '../../src/common/editor/storage/source-write-repository.ts';

export interface FixtureHooks {
	onGetMetadata?: (record: StorageRecord | null, sourceId: string) => PromiseLike<void> | void;
	onPutMetadata?: (record: StorageRecord) => PromiseLike<void> | void;
	onWriteChunk?: (record: Record<string, unknown>) => PromiseLike<void> | void;
	onDeleteChunks?: (token: string) => PromiseLike<void> | void;
	onRelease?: () => PromiseLike<void> | void;
	onDeleteStored?: (record: StorageRecord) => PromiseLike<void> | void;
}

export function sourceWriterFixture(hooks: FixtureHooks) {
	const metadata = new Map<string, StorageRecord>();
	const chunks = new Map<string, Record<string, unknown>>();
	const previous: StorageRecord = {
		id: 'source-a',
		storage: 'indexeddb-chunks',
		sourceToken: 'old-token',
		frameCount: 2,
		frameLength: 2,
		channelCount: 1,
		sampleRate: 48_000,
		chunkFrames: 2,
		chunkCount: 1,
	};
	const records = {
		async getMetadata(sourceId: string) {
			const record = metadata.get(sourceId) ?? null;
			await hooks.onGetMetadata?.(record, sourceId);
			return record ? structuredClone(record) : null;
		},
		async getMetadataMany(sourceIds: readonly string[]) {
			const snapshot = sourceIds.map((sourceId) => metadata.get(sourceId) ?? null);
			await Promise.all(sourceIds.map((sourceId, index) => hooks.onGetMetadata?.(snapshot[index] ?? null, sourceId)));
			return structuredClone(snapshot);
		},
		async putMetadata(record: StorageRecord) {
			metadata.set(String(record.id), structuredClone(record));
			await hooks.onPutMetadata?.(record);
		},
		async putMetadataIfAbsent(record: StorageRecord) {
			if (metadata.has(String(record.id))) return false;
			metadata.set(String(record.id), structuredClone(record));
			await hooks.onPutMetadata?.(record);
			return true;
		},
		async publishStagedMetadata(record: StorageRecord, _stage: unknown, ifAbsent: boolean, expectedSourceToken?: string) {
			if (ifAbsent) return this.putMetadataIfAbsent(record);
			if (metadata.get(String(record.id))?.sourceToken !== expectedSourceToken) return false;
			return this.putMetadata(record).then(() => true);
		},
		async putDerivedMetadataIfBaseCurrent(record: StorageRecord, expectedBase: StorageRecord) {
			const currentBase = metadata.get(String(expectedBase.id));
			if (!sameStoredSourceIdentity(currentBase, expectedBase)) return 'base-changed' as const;
			if (metadata.has(String(record.id))) return 'target-exists' as const;
			metadata.set(String(record.id), structuredClone(record));
			await hooks.onPutMetadata?.(record);
			return 'published' as const;
		},
		async deleteMetadataIfUnreferenced(sourceId: string) {
			const current = metadata.get(sourceId);
			if (!current) return { status: 'missing' } as const;
			const dependent = [...metadata.values()].find((candidate) => candidate.baseSourceId === sourceId);
			if (dependent) {
				return { status: 'retained', dependentSourceId: String(dependent.id) } as const;
			}
			metadata.delete(sourceId);
			return { status: 'deleted', record: structuredClone(current) } as const;
		},
		async deleteMetadata(sourceId: string) { metadata.delete(sourceId); },
		async deleteMetadataIfCurrent(expected: StorageRecord) {
			const current = metadata.get(String(expected.id));
			if (!sameStoredSourceIdentity(current, expected)) return false;
			metadata.delete(String(expected.id));
			return true;
		},
		async compareAndSwapMetadata(expected: StorageRecord, replacement: StorageRecord) {
			const current = metadata.get(String(expected.id));
			if (!sameStoredSourceIdentity(current, expected)) return false;
			metadata.set(String(replacement.id), structuredClone(replacement));
			return true;
		},
		async writeChunk(record: Record<string, unknown>) {
			await hooks.onWriteChunk?.(record);
			chunks.set(String(record.key), structuredClone(record));
		},
		async deleteChunks(token: string) {
			await hooks.onDeleteChunks?.(token);
			for (const [key, record] of chunks) {
				if (record.sourceToken === token) chunks.delete(key);
			}
		},
		async list() { return [...metadata.values()].map((record) => structuredClone(record)); },
	};
	const repository = new SourceWriteRepository({
		records: records as never,
		staging: { acquire: async () => ({
			checkpoint: async () => undefined,
			release: async () => { await hooks.onRelease?.(); },
		}) } as never,
		pcm: {} as never,
		opfs: { createPcmWriter: async () => null } as never,
		database: async () => null,
		deleteStoredSource: async (source) => {
			await hooks.onDeleteStored?.(source);
			await records.deleteChunks(String(source.sourceToken));
		},
	});
	return {
		chunkTokens: () => [...new Set([...chunks.values()].map((record) => String(record.sourceToken)))].sort(),
		metadata,
		previous,
		records,
		repository,
		seedPrevious() {
			metadata.set('source-a', structuredClone(previous));
			chunks.set('old-token:0000000000', { key: 'old-token:0000000000', sourceToken: 'old-token' });
		},
		seedBase() {
			metadata.set('base-source', {
				id: 'base-source',
				storage: 'indexeddb-chunks',
				sourceToken: 'base-token',
				frameCount: 2,
				frameLength: 2,
				channelCount: 1,
				sampleRate: 48_000,
				chunkFrames: 2,
				chunkCount: 1,
			});
		},
	};
}

export function sourceMetadata(): Record<string, unknown> {
	return { name: 'source.wav', mimeType: 'audio/wav', sampleRate: 48_000, channelCount: 1, chunkFrames: 2 };
}
