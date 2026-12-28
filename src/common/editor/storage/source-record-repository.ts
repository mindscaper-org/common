/* SPDX-License-Identifier: AGPL-3.0-only */

import { collectRecoverableProjectStorageKeys as collectProjectStorageKeys, assertSourceNotRecoveryRetained, assertStoredSourceNotRecoveryRetained } from './recovery-retention-roots.ts';
import { createAbortGuard } from '../../foundation/abort-error.ts';
import { deleteByIndex, request, transact } from '../../media/indexeddb.ts';
import {
	cloneChunk,
	sameStoredSourceIdentity,
	type StorageRecord,
} from './media-records.ts';
import { MEDIA_ASSET_STAGING_STORE_NAME } from './media-asset-staging-schema.ts';
import { SOURCE_TOKEN_REFERENCE_INDEX_NAME } from './indexeddb-schema.ts';
import {
	MediaAssetStagingLease,
	revokeSourceStageInMemory,
	revokeSourceStageInStore,
} from './media-asset-staging-repository.ts';
import type { StorageRepositoryPort } from './repository-port.ts';
import type { RetentionSessionGuard } from './retention-session-guard.ts';
import { matchesSourceChunkOwner } from './source-chunk-ownership.ts';
import type { SourceChunkEntry } from './source-chunk-scan.ts';
import { cloneStorageValue as clone } from './storage-clone.ts';
import {
	findMemoryDependentSourceId,
	findStoredDependentSourceId,
} from './source-dependency-query.ts';

const throwIfAborted = createAbortGuard('Audio source loading was cancelled.');

export interface SourceChunkRecord extends Record<string, unknown> {
	readonly key: string;
	readonly sourceToken: string;
	readonly index: number;
}

export type DerivedSourcePublicationResult = 'published' | 'base-changed' | 'target-exists';

export type SourceMetadataDeletionResult =
	| { readonly status: 'missing' }
	| { readonly status: 'retained'; readonly dependentSourceId: string }
	| { readonly status: 'deleted'; readonly record: StorageRecord };

/** Metadata and chunk records for immutable PCM sources. */
export class SourceRecordRepository {
	readonly #port: StorageRepositoryPort;
	readonly #sessionGuard: RetentionSessionGuard | null;

	constructor(port: StorageRepositoryPort, sessionGuard: RetentionSessionGuard | null = null) {
		this.#port = port;
		this.#sessionGuard = sessionGuard;
	}

	async getMetadata(sourceId: string): Promise<StorageRecord | null> {
		const database = await this.#port.database();
		if (database) {
			const stored = await transact(database, 'sources', 'readonly', ({ sources }) => request(sources.get(sourceId)));
			return (stored as StorageRecord | undefined) ?? null;
		}
		return clone(this.#port.memory.sources.get(sourceId) as StorageRecord | undefined) ?? null;
	}

	/** Read detached complete records together from one readonly database snapshot. */
	async getMetadataMany(sourceIds: readonly string[]): Promise<readonly (StorageRecord | null)[]> {
		return (await this.#readMetadataMany(sourceIds, true)).map((value) => value ?? null);
	}

	/** Fresh scalar generation identities share one readonly snapshot without cloning immutable layouts. */
	async getGenerationFences(sourceIds: readonly string[]): Promise<readonly (StorageRecord | null)[]> {
		return (await this.#readMetadataMany(sourceIds)).map((value) => value ? {
			id: value.id, storage: value.storage, sourceToken: value.sourceToken, path: value.path,
			baseSourceId: value.baseSourceId, pcmEncodingVersion: value.pcmEncodingVersion,
		} : null);
	}

	async #readMetadataMany(sourceIds: readonly string[], detachMemory = false): Promise<readonly (StorageRecord | undefined)[]> {
		const database = await this.#port.database();
		if (database) return transact(database, 'sources', 'readonly', ({ sources }) => Promise.all(
			sourceIds.map((sourceId) => request(sources.get(sourceId)) as Promise<StorageRecord | undefined>),
		));
		return sourceIds.map((sourceId) => {
			const value = this.#port.memory.sources.get(sourceId) as StorageRecord | undefined;
			return detachMemory ? clone(value) : value;
		});
	}

	async list(): Promise<StorageRecord[]> {
		const database = await this.#port.database();
		return database
			? transact(database, 'sources', 'readonly', ({ sources }) => request(sources.getAll()))
			: Array.from(this.#port.memory.sources.values(), (value) => clone(value as StorageRecord));
	}

	/** Temporary storage cleanup needs only the physical path and generation token. */
	async retentionRoots(): Promise<{ tokens: Set<string>; paths: Set<string> }> {
		const database = await this.#port.database();
		if (database) {
			const { indexedSourceRetentionRoots } = await import('./source-chunk-cleanup.ts');
			return indexedSourceRetentionRoots(database);
		}
		const tokens = new Set<string>(), paths = new Set<string>();
		for (const source of this.#port.memory.sources.values()) {
			if (!source || typeof source !== 'object') continue;
			const { sourceToken, path } = source as StorageRecord;
			if (typeof sourceToken === 'string' && sourceToken) tokens.add(sourceToken);
			if (typeof path === 'string' && path) paths.add(path);
		}
		return { tokens, paths };
	}

	async putMetadata(record: StorageRecord): Promise<void> {
		if (!record.id) throw new TypeError('Source metadata requires an id.');
		const database = await this.#port.database();
		if (!database) this.#port.memory.sources.set(record.id, clone(record));
		else await transact(database, 'sources', 'readwrite', ({ sources }) => { sources.put(record); });
	}

	async putMetadataIfAbsent(record: StorageRecord): Promise<boolean> {
		if (!record.id) throw new TypeError('Source metadata requires an id.');
		const database = await this.#port.database();
		if (!database) {
			if (this.#port.memory.sources.has(record.id)) return false;
			this.#port.memory.sources.set(record.id, clone(record));
			return true;
		}
		return transact(database, 'sources', 'readwrite', async ({ sources }) => {
			if (await request(sources.get(record.id as string)) !== undefined) return false;
			sources.put(record);
			return true;
		});
	}

	/** Publish PCM only while its durable stage is current, consuming the stage atomically. */
	async publishStagedMetadata(
		record: StorageRecord,
		stage: MediaAssetStagingLease,
		ifAbsent: boolean,
		expectedSourceToken?: string,
	): Promise<boolean> {
		if (!record.id) throw new TypeError('Source metadata requires an id.');
		if (!ifAbsent && !expectedSourceToken) throw new TypeError('An expected source generation is required for replacement.');
		const sourceId = record.id;
		const database = await this.#port.database();
		if (!database) {
			stage.assertInMemory();
			const current = this.#port.memory.sources.get(sourceId) as StorageRecord | undefined;
			if (ifAbsent ? current !== undefined : !current || current.sourceToken !== expectedSourceToken) return false;
			if (current && !ifAbsent) {
				if (this.#sessionGuard?.hasOtherMemorySession()) return false;
				assertSourceNotRecoveryRetained(sourceId, this.#port.memory.analysis.values());
				if (sourceIsDurablyReferenced(
					sourceId, [...this.#port.memory.projects.values()], [...this.#port.memory.revisions.values()],
					this.#port.validateProjectForRetention,
				)) return false;
				if (findMemoryDependentSourceId(this.#port.memory.sources, sourceId) !== null) return false;
			}
			const stored = clone(record);
			stage.completeInMemory();
			this.#port.memory.sources.set(sourceId, stored);
			return true;
		}
		if (!ifAbsent) await this.#sessionGuard?.reclaimStoppedSessions(database);
		const storeNames = ifAbsent
			? ['sources', MEDIA_ASSET_STAGING_STORE_NAME]
			: ['projects', 'revisions', 'settings', 'analysis', 'sources', MEDIA_ASSET_STAGING_STORE_NAME];
		return transact(database, storeNames, 'readwrite', async (stores) => {
			const sources = stores.sources;
			const staging = stores[MEDIA_ASSET_STAGING_STORE_NAME];
			await stage.assertInStore(staging);
			const current = await request(sources.get(sourceId)) as StorageRecord | undefined;
			if (ifAbsent ? current !== undefined : !current || current.sourceToken !== expectedSourceToken) return false;
			if (current && !ifAbsent) {
				if (await this.#sessionGuard?.hasOtherOrLostSession(stores.settings)) return false;
				const [projects, revisions] = await Promise.all([
					request(stores.projects.getAll()), request(stores.revisions.getAll()),
				]);
				await assertStoredSourceNotRecoveryRetained(sourceId, stores.analysis);
				if (sourceIsDurablyReferenced(sourceId, projects, revisions, this.#port.validateProjectForRetention)) return false;
				if (await findStoredDependentSourceId(sources, sourceId) !== null) return false;
			}
			await request(sources.put(record));
			await stage.completeInStore(staging);
			return true;
		});
	}

	/** Atomically revoke an unpublished stage and return any owned OPFS body still to remove. */
	async discardUnpublishedStage(sourceToken: string): Promise<false | MediaAssetStagingLease | null> {
		const database = await this.#port.database();
		if (!database) {
			const memory = this.#port.memory;
			for (const value of memory.sources.values()) {
				if ((value as StorageRecord | null)?.sourceToken === sourceToken) return false;
			}
			const pathStage = revokeSourceStageInMemory(memory.mediaAssetStaging, sourceToken);
			for (const [key, value] of memory.sourceChunks) {
				if (asChunk(value)?.sourceToken === sourceToken) memory.sourceChunks.delete(key);
			}
			return pathStage && new MediaAssetStagingLease(this.#port, null, pathStage);
		}
		const pathStage = await transact(database, ['sources', 'sourceChunks', MEDIA_ASSET_STAGING_STORE_NAME], 'readwrite', async (stores) => {
			if (await request(stores.sources.index(SOURCE_TOKEN_REFERENCE_INDEX_NAME).getKey(sourceToken)) !== undefined) return false;
			const pathStage = await revokeSourceStageInStore(stores[MEDIA_ASSET_STAGING_STORE_NAME], sourceToken);
			await deleteByIndex(stores.sourceChunks.index('sourceToken'), sourceToken);
			return pathStage;
		});
		return pathStage && new MediaAssetStagingLease(this.#port, database, pathStage);
	}

	async putDerivedMetadataIfBaseCurrent(
		record: StorageRecord,
		expectedBase: StorageRecord,
		expectedDependencies: readonly StorageRecord[] = [expectedBase],
		stage?: MediaAssetStagingLease,
	): Promise<DerivedSourcePublicationResult> {
		if (!record.id || !expectedBase.id || expectedDependencies[0]?.id !== expectedBase.id
			|| record.baseSourceId !== expectedDependencies.at(-1)?.id) {
			throw new TypeError('Derived source metadata requires its expected base source identity.');
		}
		const database = await this.#port.database();
		if (!database) {
			const target = this.#port.memory.sources.get(record.id) as StorageRecord | undefined;
			if (target) return 'target-exists';
			for (const expected of expectedDependencies) {
				const current = this.#port.memory.sources.get(expected.id as string) as StorageRecord | undefined;
				if (!sameStoredSourceIdentity(current, expected)) return 'base-changed';
			}
			const stored = clone(record);
			stage?.completeInMemory();
			this.#port.memory.sources.set(record.id, stored);
			return 'published';
		}
		const storeNames = stage ? ['sources', MEDIA_ASSET_STAGING_STORE_NAME] : 'sources';
		return transact(database, storeNames, 'readwrite', async (stores) => {
			const { sources } = stores;
			const [target, ...dependencies] = await Promise.all([
				request(sources.get(record.id as string)),
				...expectedDependencies.map((expected) => request(sources.get(expected.id as string))),
			]);
			if (target !== undefined) return 'target-exists';
			if (dependencies.some((current, index) => !sameStoredSourceIdentity(
				current as StorageRecord | undefined, expectedDependencies[index],
			))) return 'base-changed';
			await request(sources.put(record));
			if (stage) await stage.completeInStore(stores[MEDIA_ASSET_STAGING_STORE_NAME]);
			return 'published';
		});
	}

	async deleteMetadataIfUnreferenced(sourceId: string): Promise<SourceMetadataDeletionResult> {
		const database = await this.#port.database();
		if (!database) {
			const current = this.#port.memory.sources.get(sourceId) as StorageRecord | undefined;
			if (!current) return { status: 'missing' };
			const dependentSourceId = findMemoryDependentSourceId(this.#port.memory.sources, sourceId);
			if (dependentSourceId !== null) {
				return { status: 'retained', dependentSourceId };
			}
			this.#port.memory.sources.delete(sourceId);
			return { status: 'deleted', record: clone(current) };
		}
		return transact(database, 'sources', 'readwrite', async ({ sources }) => {
			const [current, dependentSourceId] = await Promise.all([
				request(sources.get(sourceId)),
				findStoredDependentSourceId(sources, sourceId),
			]);
			if (current === undefined) return { status: 'missing' };
			if (dependentSourceId !== null) return { status: 'retained', dependentSourceId };
			sources.delete(sourceId);
			return { status: 'deleted', record: clone(current as StorageRecord) };
		});
	}

	async deleteMetadata(sourceId: string): Promise<void> {
		const database = await this.#port.database();
		if (!database) this.#port.memory.sources.delete(sourceId);
		else await transact(database, 'sources', 'readwrite', ({ sources }) => { sources.delete(sourceId); });
	}

	async deleteMetadataIfCurrent(expected: StorageRecord): Promise<boolean> {
		if (!expected.id) return false;
		const sourceId = expected.id;
		const database = await this.#port.database();
		if (!database) {
			const memory = this.#port.memory;
			const current = memory.sources.get(sourceId) as StorageRecord | undefined;
			if (!sameStoredSourceIdentity(current, expected)) return false;
			if (this.#sessionGuard?.hasOtherMemorySession()) {
				throw new Error(`Source ${sourceId} is retained by another open editor session.`);
			}
			assertSourceNotRecoveryRetained(sourceId, memory.analysis.values());
			if (sourceIsDurablyReferenced(sourceId, [...memory.projects.values()], [...memory.revisions.values()], this.#port.validateProjectForRetention)) {
				throw new Error(`Source ${sourceId} is retained by a saved project or revision.`);
			}
			const dependent = findMemoryDependentSourceId(memory.sources, sourceId);
			if (dependent !== null) throw new Error(`Source ${sourceId} is retained by derived source ${dependent}.`);
			memory.sources.delete(sourceId);
			return true;
		}
		await this.#sessionGuard?.reclaimStoppedSessions(database);
		return transact(database, ['projects', 'revisions', 'settings', 'analysis', 'sources'], 'readwrite', async (stores) => {
			const { sources } = stores;
			const current = await request(sources.get(sourceId)) as StorageRecord | undefined;
			if (!sameStoredSourceIdentity(current, expected)) return false;
			if (await this.#sessionGuard?.hasOtherOrLostSession(stores.settings)) {
				throw new Error(`Source ${sourceId} is retained by another open editor session.`);
			}
			const [projects, revisions, dependent] = await Promise.all([
				request(stores.projects.getAll()), request(stores.revisions.getAll()),
				findStoredDependentSourceId(sources, sourceId),
			]);
			await assertStoredSourceNotRecoveryRetained(sourceId, stores.analysis);
			if (sourceIsDurablyReferenced(sourceId, projects, revisions, this.#port.validateProjectForRetention)) {
				throw new Error(`Source ${sourceId} is retained by a saved project or revision.`);
			}
			if (dependent !== null) throw new Error(`Source ${sourceId} is retained by derived source ${dependent}.`);
			sources.delete(sourceId);
			return true;
		});
	}

	async writeChunk(
		record: SourceChunkRecord, stage?: MediaAssetStagingLease, { renew = false } = {},
	): Promise<void> {
		const database = await this.#port.database();
		if (!database) {
			stage?.assertInMemory({ renew });
			this.#port.memory.sourceChunks.set(record.key, cloneChunk(record));
			return;
		}
		const stores = stage ? ['sourceChunks', MEDIA_ASSET_STAGING_STORE_NAME] : 'sourceChunks';
		await transact(database, stores, 'readwrite', async (transaction) => {
			if (stage) await stage.assertInStore(transaction[MEDIA_ASSET_STAGING_STORE_NAME], { renew });
			await request(transaction.sourceChunks.put(record));
		});
	}

	async *chunks(token: string): AsyncGenerator<SourceChunkRecord> {
		for await (const entry of this.chunkEntries(token, false)) yield await entry.load();
	}

	async *chunkEntries(token: string, selective = true, signal?: AbortSignal): AsyncGenerator<SourceChunkEntry> {
		throwIfAborted(signal);
		const { scanSourceChunks } = await import('./source-chunk-scan.ts');
		yield* scanSourceChunks(this.#port, token, selective, signal);
	}

	async chunk(token: string, index: number, signal?: AbortSignal): Promise<SourceChunkRecord | null> {
		throwIfAborted(signal);
		const key = `${token}:${String(index).padStart(10, '0')}`;
		const database = await this.#port.database();
		throwIfAborted(signal);
		const value = !database
			? this.#port.memory.sourceChunks.get(key)
			: await transact(database, 'sourceChunks', 'readonly', ({ sourceChunks }) => request(sourceChunks.get(key)));
		throwIfAborted(signal);
		if (value === undefined) return null;
		if (!matchesSourceChunkOwner(value, key, token, index)) {
			throw new Error('The stored audio source chunk does not match its immutable source generation.');
		}
		return detachChunk(value, Boolean(database));
	}

	/** Fresh bounded owner discovery reads only the winning PCM payload. */
	async firstChunk(tokens: readonly string[], index: number, signal?: AbortSignal): Promise<{
		readonly ownerIndex: number; readonly record: SourceChunkRecord;
	} | null> {
		const { findFirstSourceChunk } = await import('./source-chunk-scan.ts');
		return findFirstSourceChunk(this.#port, tokens, index, signal, detachChunk);
	}

	async deleteChunks(token: string | null | undefined): Promise<void> {
		if (!token) return;
		const database = await this.#port.database();
		if (!database) {
			for (const [key, value] of this.#port.memory.sourceChunks) {
				if (asChunk(value)?.sourceToken === token) this.#port.memory.sourceChunks.delete(key);
			}
			return;
		}
		await transact(database, 'sourceChunks', 'readwrite', ({ sourceChunks }) => (
			deleteByIndex(sourceChunks.index('sourceToken'), token)
		));
	}

	async deleteChunksFrom(token: string, firstIndex: number): Promise<void> {
		const database = await this.#port.database();
		if (!database) {
			for (const [key, value] of this.#port.memory.sourceChunks) {
				const record = asChunk(value);
				if (record?.sourceToken === token && record.index >= firstIndex) {
					this.#port.memory.sourceChunks.delete(key);
				}
			}
			return;
		}
		const { deleteSourceChunkTail } = await import('./source-chunk-scan.ts');
		await deleteSourceChunkTail(database, token, firstIndex);
	}

	async cleanupStaleChunks(retainedTokens: ReadonlySet<string>, cutoff: number): Promise<void> {
		const { cleanupStaleSourceChunks } = await import('./source-chunk-cleanup.ts');
		return cleanupStaleSourceChunks(this.#port, retainedTokens, cutoff);
	}

	async replaceChunkIfCurrent(expectedSource: StorageRecord, record: SourceChunkRecord): Promise<boolean> {
		const database = await this.#port.database();
		if (!database || !expectedSource.id) return false;
		return transact(database, ['sources', 'sourceChunks'], 'readwrite', async ({ sources, sourceChunks }) => {
			const current = await request(sources.get(expectedSource.id as string)) as StorageRecord | undefined;
			if (!sameStoredSourceIdentity(current, expectedSource)) return false;
			sourceChunks.put(record);
			return true;
		});
	}

	async compareAndSwapMetadata(expected: StorageRecord, replacement: StorageRecord): Promise<boolean> {
		if (!expected.id || !replacement.id) return false;
		if (expected.id !== replacement.id) throw new TypeError('Source metadata cannot change its id.');
		const sourceId = expected.id;
		const changesGeneration = !sameStoredSourceIdentity(expected, replacement);
		const database = await this.#port.database();
		if (!database) {
			const memory = this.#port.memory;
			const current = memory.sources.get(sourceId) as StorageRecord | undefined;
			if (!sameStoredSourceIdentity(current, expected)) return false;
			if (changesGeneration) {
				if (this.#sessionGuard?.hasOtherMemorySession()) {
					throw new Error(`Source ${sourceId} is retained by another open editor session.`);
				}
				assertSourceNotRecoveryRetained(sourceId, memory.analysis.values());
				if (sourceIsDurablyReferenced(sourceId, [...memory.projects.values()], [...memory.revisions.values()], this.#port.validateProjectForRetention)) {
					throw new Error(`Source ${sourceId} is retained by a saved project or revision.`);
				}
				const dependent = findMemoryDependentSourceId(memory.sources, sourceId);
				if (dependent !== null) throw new Error(`Source ${sourceId} is retained by derived source ${dependent}.`);
			}
			memory.sources.set(sourceId, clone(replacement));
			return true;
		}
		if (changesGeneration) await this.#sessionGuard?.reclaimStoppedSessions(database);
		const stores = changesGeneration ? ['projects', 'revisions', 'settings', 'analysis', 'sources'] : ['sources'];
		return transact(database, stores, 'readwrite', async (transactionStores) => {
			const { sources } = transactionStores;
			const current = await request(sources.get(sourceId)) as StorageRecord | undefined;
			if (!sameStoredSourceIdentity(current, expected)) return false;
			if (changesGeneration) {
				if (await this.#sessionGuard?.hasOtherOrLostSession(transactionStores.settings)) {
					throw new Error(`Source ${sourceId} is retained by another open editor session.`);
				}
				const [projects, revisions, dependent] = await Promise.all([
					request(transactionStores.projects.getAll()), request(transactionStores.revisions.getAll()),
					findStoredDependentSourceId(sources, sourceId),
				]);
				await assertStoredSourceNotRecoveryRetained(sourceId, transactionStores.analysis);
				if (sourceIsDurablyReferenced(sourceId, projects, revisions, this.#port.validateProjectForRetention)) {
					throw new Error(`Source ${sourceId} is retained by a saved project or revision.`);
				}
				if (dependent !== null) throw new Error(`Source ${sourceId} is retained by derived source ${dependent}.`);
			}
			sources.put(replacement);
			return true;
		});
	}
}

function sourceIsDurablyReferenced(sourceId: string, projects: unknown[], revisions: unknown[], validate?: (project: unknown) => boolean): boolean {
	const retained = new Set<string>();
	for (const project of projects) collectProjectStorageKeys(project, retained, validate);
	for (const revision of revisions) {
		const record = revision && typeof revision === 'object'
			? revision as Readonly<{ project?: unknown }> : null;
		collectProjectStorageKeys(record?.project, retained, validate);
	}
	return retained.has(sourceId);
}

function detachChunk(record: SourceChunkRecord, ownsRecord: boolean): SourceChunkRecord {
	// IndexedDB returns detached data. Older typed payload views still need an exact buffer.
	return ownsRecord && !ArrayBuffer.isView(record.payload) ? record : cloneChunk(record) as SourceChunkRecord;
}

function asChunk(value: unknown): SourceChunkRecord | null {
	if (!value || typeof value !== 'object') return null;
	return value as SourceChunkRecord;
}
