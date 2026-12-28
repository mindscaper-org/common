/* SPDX-License-Identifier: AGPL-3.0-only */

import { collectRecoverableProjectStorageKeys as collectProjectStorageKeys, assertSourceNotRecoveryRetained, assertStoredSourceNotRecoveryRetained, readStoredRecordingRecoveryRows } from './recovery-retention-roots.ts';
import {
	DERIVATIVE_CACHE_ENTRY_STORE_NAME,
	VIDEO_DERIVATIVE_STORE_NAME,
} from './derivative-cache-entry.ts';
import { deleteByIndex, request, transact } from '../../media/indexeddb.ts';
import { isOpfsPcmStorage, sameStoredSourceIdentity, type StorageRecord } from './media-records.ts';
import { SOURCE_TOKEN_REFERENCE_INDEX_NAME } from './indexeddb-schema.ts';
import { BINARY_PATH_REFERENCE_INDEX_NAME } from './media-asset-chunk-schema.ts';
import {
	MEDIA_ASSET_STAGING_PATH_INDEX_NAME, MEDIA_ASSET_STAGING_STORE_NAME, PUBLISHED_SOURCE_DISCARD_PREFIX,
	type MediaAssetStagingLeaseRecord,
} from './media-asset-staging-schema.ts';
import { closedMediaAssetPathLease } from './media-asset-path-staging.ts';
import {
	assertPathCapacityInMemory, assertPathCapacityInStore, createLease, MediaAssetStagingLease, MediaAssetStagingLeaseError,
	memoryState, sourceStageRevocation, stagingLease, storedLeases, storeState,
} from './media-asset-staging-repository.ts';
import type { StorageRepositoryPort } from './repository-port.ts';
import type { RetentionSessionGuard } from './retention-session-guard.ts';
import { selectStorageRecords } from './storage-record-projection.ts';
import { cloneStorageValue as clone } from './storage-clone.ts';
import {
	findMemoryDependentSourceId,
	findStoredDependentSourceId,
} from './source-dependency-query.ts';
import { deletePairedVideoDerivativeRecords } from './video-derivative-repository.ts';
import { SOURCE_ANALYSIS_CACHE_PREFIXES } from '../source-analysis-cache.ts';
import { CATALOG_ORIGINAL_ROOT_STORE_NAME } from './media-catalog-original-schema.ts';
import { assertNoCatalogOriginalRoot } from './media-catalog-original-records.ts';
import type { TakeCycleRecoveryEnvelope } from '../take-cycle-recovery-envelope.ts';
import { takeCycleRecoveryKey } from './take-cycle-recovery-key.ts';
import { canonicalKeyValueComparison } from './key-value-canonical-comparison.ts';
import { hasStoredBinaryPathReference } from './media-binary-reference-query.ts';
import type { OpfsRepository } from './opfs-repository.ts';
import { deleteIndexedDbRetentionCandidates, type IndexedDbRetentionState } from './indexeddb-retention-prune.ts';

export type SourceStorageDeletionResult =
	| { readonly status: 'retained'; readonly dependentSourceId: string }
	| { readonly status: 'retry-cleanup'; readonly leases: readonly MediaAssetStagingLease[] }
	| {
		readonly status: 'detached';
		readonly source: StorageRecord | null;
		readonly sourceCleanup?: MediaAssetStagingLease;
		readonly mediaAsset: StorageRecord | null;
		readonly derivatives: readonly StorageRecord[];
	};

/** Reclaim an already-detached body only after its last physical reference has gone. */
export async function deleteDetachedSourceBody(
	port: StorageRepositoryPort, opfs: Pick<OpfsRepository, 'deletePath'>, source: StorageRecord,
): Promise<void> {
	if (isOpfsPcmStorage(source.storage) && source.path) {
		if (!await hasStoredBinaryPathReference(port, source.path)) await opfs.deletePath(source.path);
		return;
	}
	const token = source.sourceToken;
	if (!token) return;
	const database = await port.database();
	if (!database) return deleteUnownedMemoryChunks(port.memory.sources, port.memory.sourceChunks, token);
	await transact(database, ['sources', 'sourceChunks'], 'readwrite', async ({ sources, sourceChunks }) => {
		if (await request(sources.index(SOURCE_TOKEN_REFERENCE_INDEX_NAME).getKey(token)) === undefined) {
			await deleteByIndex(sourceChunks.index('sourceToken'), token);
		}
	});
}

/** Atomically revoke an unpublished stage and return any owned OPFS body still to remove. */
export async function discardUnpublishedSourceStage(
	port: StorageRepositoryPort, sourceToken: string,
): Promise<false | MediaAssetStagingLease | null> {
	const database = await port.database();
	if (!database) {
		const memory = port.memory;
		for (const value of memory.sources.values()) {
			if (asStorageRecord(value)?.sourceToken === sourceToken) return false;
		}
		const pathStage = revokeSourceStageInMemory(memory.mediaAssetStaging, sourceToken);
		for (const [key, value] of memory.sourceChunks) {
			if (asStorageRecord(value)?.sourceToken === sourceToken) memory.sourceChunks.delete(key);
		}
		return pathStage && new MediaAssetStagingLease(port, null, pathStage);
	}
	const pathStage = await transact(database, ['sources', 'sourceChunks', MEDIA_ASSET_STAGING_STORE_NAME], 'readwrite', async (stores) => {
		if (await request(stores.sources.index(SOURCE_TOKEN_REFERENCE_INDEX_NAME).getKey(sourceToken)) !== undefined) return false;
		const pathStage = await revokeSourceStageInStore(stores[MEDIA_ASSET_STAGING_STORE_NAME], sourceToken);
		await deleteByIndex(stores.sourceChunks.index('sourceToken'), sourceToken);
		return pathStage;
	});
	return pathStage && new MediaAssetStagingLease(port, database, pathStage);
}

/** Compare-delete source metadata without taking ownership of its physical payload. */
export async function deleteSourceMetadataIfCurrent(
	port: StorageRepositoryPort, sessionGuard: RetentionSessionGuard | null, expected: StorageRecord,
): Promise<boolean> {
	if (!expected.id) return false;
	const sourceId = expected.id;
	const database = await port.database();
	if (!database) {
		const memory = port.memory;
		const current = memory.sources.get(sourceId) as StorageRecord | undefined;
		if (!sameStoredSourceIdentity(current, expected)) return false;
		if (sessionGuard?.hasOtherMemorySession()) {
			throw new Error(`Source ${sourceId} is retained by another open editor session.`);
		}
		assertSourceNotRecoveryRetained(sourceId, memory.analysis.values());
		assertNotDurablyReferenced(sourceId, [...memory.projects.values()], [...memory.revisions.values()], port.validateProjectForRetention);
		const dependent = findMemoryDependentSourceId(memory.sources, sourceId);
		if (dependent !== null) throw new Error(`Source ${sourceId} is retained by derived source ${dependent}.`);
		memory.sources.delete(sourceId);
		return true;
	}
	await sessionGuard?.reclaimStoppedSessions(database);
	return transact(database, ['projects', 'revisions', 'settings', 'analysis', 'sources'], 'readwrite', async (stores) => {
		const { sources } = stores;
		const current = await request(sources.get(sourceId)) as StorageRecord | undefined;
		if (!sameStoredSourceIdentity(current, expected)) return false;
		if (await sessionGuard?.hasOtherOrLostSession(stores.settings)) {
			throw new Error(`Source ${sourceId} is retained by another open editor session.`);
		}
		const [projects, revisions, dependent] = await Promise.all([
			request(stores.projects.getAll()), request(stores.revisions.getAll()),
			findStoredDependentSourceId(sources, sourceId),
		]);
		await assertStoredSourceNotRecoveryRetained(sourceId, stores.analysis);
		assertNotDurablyReferenced(sourceId, projects, revisions, port.validateProjectForRetention);
		if (dependent !== null) throw new Error(`Source ${sourceId} is retained by derived source ${dependent}.`);
		sources.delete(sourceId);
		return true;
	});
}

/** Atomically detach one source generation and every by-id payload it currently owns. */
export class SourceDeletionRepository {
	readonly #port: StorageRepositoryPort;
	readonly #sessionGuard: RetentionSessionGuard | null;

	constructor(port: StorageRepositoryPort, sessionGuard: RetentionSessionGuard | null = null) {
		this.#port = port;
		this.#sessionGuard = sessionGuard;
	}

	detachExpiredSources(database: IDBDatabase, state: IndexedDbRetentionState) {
		return deleteIndexedDbRetentionCandidates(database, this.#sessionGuard ?? undefined, state, this.#port.validateProjectForRetention);
	}

	async detachIfUnreferenced(sourceId: string): Promise<SourceStorageDeletionResult> {
		const database = await this.#port.database();
		if (!database) return this.#detachMemory(sourceId);
		await this.#sessionGuard?.reclaimStoppedSessions(database);
		return transact(database, [
			'projects',
			'revisions',
			'settings',
			'analysis',
			'sources',
			'sourceChunks',
			MEDIA_ASSET_STAGING_STORE_NAME,
			'mediaAssets',
			CATALOG_ORIGINAL_ROOT_STORE_NAME,
			VIDEO_DERIVATIVE_STORE_NAME,
			DERIVATIVE_CACHE_ENTRY_STORE_NAME,
		], 'readwrite', async (stores) => {
			const staging = stores[MEDIA_ASSET_STAGING_STORE_NAME];
			const pending = this.#pendingCleanup(await request(staging.index(MEDIA_ASSET_STAGING_PATH_INDEX_NAME).getAll()), sourceId, database);
			if (pending) return pending;
			await assertNoCatalogOriginalRoot(stores[CATALOG_ORIGINAL_ROOT_STORE_NAME], sourceId);
			const [projects, revisions, otherSession] = await Promise.all([
				request(stores.projects.getAll()),
				request(stores.revisions.getAll()),
				this.#sessionGuard?.hasOtherOrLostSession(stores.settings) ?? false,
			]);
			if (otherSession) throw new Error(`Source ${sourceId} is retained by another open editor session.`);
			await assertStoredSourceNotRecoveryRetained(sourceId, stores.analysis);
			assertNotDurablyReferenced(sourceId, projects, revisions, this.#port.validateProjectForRetention);
			const sources = stores.sources;
			const source = asStorageRecord(await request(sources.get(sourceId)));
			if (source) {
				const dependentSourceId = await findStoredDependentSourceId(sources, sourceId);
				if (dependentSourceId !== null) return { status: 'retained', dependentSourceId };
			}
			const [mediaAssetValue, ...waveformValues] = await Promise.all([
				request(stores.mediaAssets.get(sourceId)),
				...SOURCE_ANALYSIS_CACHE_PREFIXES.map((prefix) => (
					request(stores.analysis.get(`${prefix}${sourceId}`))
				)),
			]);
			const mediaAsset = asStorageRecord(mediaAssetValue);
			const derivatives = await deletePairedVideoDerivativeRecords(stores, sourceId);
			let sourceCleanup: MediaAssetStagingLease | undefined;
			if (source) {
				await request(sources.delete(sourceId));
				if (isOpfsPcmStorage(source.storage) && source.path) {
					if (await request(sources.index(BINARY_PATH_REFERENCE_INDEX_NAME).getKey(source.path)) === undefined) {
						const lease = await retirePublishedSourceInStore(staging, sourceDisposalOwner(source), source.path, sourceId);
						if (lease) sourceCleanup = new MediaAssetStagingLease(this.#port, database, lease);
					}
				} else if (source.sourceToken && await request(sources.index(SOURCE_TOKEN_REFERENCE_INDEX_NAME).getKey(source.sourceToken)) === undefined) {
					await deleteByIndex(stores.sourceChunks.index('sourceToken'), source.sourceToken);
				}
			}
			if (mediaAsset) stores.mediaAssets.delete(sourceId);
			for (const [index, value] of waveformValues.entries()) {
				if (value !== undefined) {
					stores.analysis.delete(`${SOURCE_ANALYSIS_CACHE_PREFIXES[index]}${sourceId}`);
				}
			}
			return {
				status: 'detached',
				source: clone(source),
				...(sourceCleanup && { sourceCleanup }),
				mediaAsset: clone(mediaAsset),
				derivatives: Object.freeze(derivatives.map(clone)),
			};
		});
	}

	/** Detach the exact generation and preserve any outstanding physical cleanup. */
	async discardCurrentIfUnreferenced(
		expected: StorageRecord, owner: string, takeRecovery?: TakeCycleRecoveryEnvelope,
	): Promise<boolean | MediaAssetStagingLease> {
		if (!expected.id) return false;
		const sourceId = expected.id;
		const { sourceToken } = expected;
		const path = isOpfsPcmStorage(expected.storage) ? expected.path ?? undefined : undefined;
		const revocable = path || sourceToken?.startsWith(`${sourceId}:pending:write-`);
		const database = await this.#port.database();
		if (!database) {
			const memory = this.#port.memory;
			const staging = memory.mediaAssetStaging;
			if (!sameStoredSourceIdentity(asStorageRecord(memory.sources.get(sourceId)), expected)) {
				const pending = matchPublishedDiscard(staging.get(publishedDiscardKey(owner)), owner, path);
				return pending ? new MediaAssetStagingLease(this.#port, null, pending) : false;
			}
			if (this.#sessionGuard?.hasOtherMemorySession()) {
				throw new Error(`Source ${sourceId} is retained by another open editor session.`);
			}
			assertSourceNotRecoveryRetained(sourceId, otherRecoveryRows(memory.analysis.values(), expected, takeRecovery));
			assertNotDurablyReferenced(sourceId, [...memory.projects.values()], [...memory.revisions.values()], this.#port.validateProjectForRetention);
			const dependentSourceId = findMemoryDependentSourceId(memory.sources, sourceId);
			if (dependentSourceId !== null) {
				throw new Error(`Source ${sourceId} is retained by derived source ${dependentSourceId}.`);
			}
			const sharedPath = path && hasOtherMemoryPathOwner(memory.sources, sourceId, path);
			const pending = revocable && !sharedPath ? retirePublishedSourceInMemory(staging, owner, path, sourceId) : null;
			memory.sources.delete(sourceId);
			if (!path) deleteUnownedMemoryChunks(memory.sources, memory.sourceChunks, sourceToken);
			return pending ? new MediaAssetStagingLease(this.#port, null, pending) : true;
		}
		await this.#sessionGuard?.reclaimStoppedSessions(database);
		const outstanding = await transact(database, ['projects', 'revisions', 'settings', 'analysis', 'sources',
			'sourceChunks', MEDIA_ASSET_STAGING_STORE_NAME,
		], 'readwrite', async (stores) => {
			const sources = stores.sources;
			const staging = stores[MEDIA_ASSET_STAGING_STORE_NAME];
			const current = asStorageRecord(await request(sources.get(sourceId)));
			if (!sameStoredSourceIdentity(current, expected)) {
				if (!path) return false;
				return matchPublishedDiscard(await request(staging.get(publishedDiscardKey(owner))), owner, path) ?? false;
			}
			const [projects, revisions, otherSession] = await Promise.all([
				request(stores.projects.getAll()),
				request(stores.revisions.getAll()),
				this.#sessionGuard?.hasOtherOrLostSession(stores.settings) ?? false,
			]);
			if (otherSession) throw new Error(`Source ${sourceId} is retained by another open editor session.`);
			const recoveryRows = await readStoredRecordingRecoveryRows(stores.analysis);
			assertSourceNotRecoveryRetained(sourceId, otherRecoveryRows(recoveryRows, expected, takeRecovery));
			assertNotDurablyReferenced(sourceId, projects, revisions, this.#port.validateProjectForRetention);
			const dependentSourceId = await findStoredDependentSourceId(sources, sourceId);
			if (dependentSourceId !== null) {
				throw new Error(`Source ${sourceId} is retained by derived source ${dependentSourceId}.`);
			}
			await request(sources.delete(sourceId));
			const sharedPath = path && await request(sources.index(BINARY_PATH_REFERENCE_INDEX_NAME).getKey(path)) !== undefined;
			const pending = revocable && !sharedPath ? await retirePublishedSourceInStore(staging, owner, path, sourceId) : null;
			if (!path && sourceToken && await request(sources.index(SOURCE_TOKEN_REFERENCE_INDEX_NAME).getKey(sourceToken)) === undefined) {
				await deleteByIndex(stores.sourceChunks.index('sourceToken'), sourceToken);
			}
			return pending ?? true;
		});
		return typeof outstanding === 'boolean' ? outstanding : new MediaAssetStagingLease(this.#port, database, outstanding);
	}

	#detachMemory(sourceId: string): SourceStorageDeletionResult {
		const memory = this.#port.memory;
		const pending = this.#pendingCleanup(memory.mediaAssetStaging.values(), sourceId, null);
		if (pending) return pending;
		if (this.#sessionGuard?.hasOtherMemorySession()) {
			throw new Error(`Source ${sourceId} is retained by another open editor session.`);
		}
		assertSourceNotRecoveryRetained(sourceId, memory.analysis.values());
		assertNotDurablyReferenced(sourceId, [...memory.projects.values()], [...memory.revisions.values()], this.#port.validateProjectForRetention);
		const source = asStorageRecord(memory.sources.get(sourceId));
		if (source) {
			const dependentSourceId = findMemoryDependentSourceId(memory.sources, sourceId);
			if (dependentSourceId !== null) {
				return { status: 'retained', dependentSourceId };
			}
		}
		const mediaAsset = asStorageRecord(memory.mediaAssets.get(sourceId));
		const derivatives = selectStorageRecords(memory.videoDerivatives.values(), candidate => candidate.sourceId === sourceId);
		let sourceCleanup: MediaAssetStagingLease | undefined;
		if (source) {
			if (isOpfsPcmStorage(source.storage) && source.path) {
				if (!hasOtherMemoryPathOwner(memory.sources, sourceId, source.path)) {
					const lease = retirePublishedSourceInMemory(memory.mediaAssetStaging, sourceDisposalOwner(source), source.path, sourceId);
					if (lease) sourceCleanup = new MediaAssetStagingLease(this.#port, null, lease);
				}
			}
			memory.sources.delete(sourceId);
			if (!isOpfsPcmStorage(source.storage) || !source.path) {
				deleteUnownedMemoryChunks(memory.sources, memory.sourceChunks, source.sourceToken);
			}
		}
		if (mediaAsset) memory.mediaAssets.delete(sourceId);
		for (const prefix of SOURCE_ANALYSIS_CACHE_PREFIXES) {
			memory.analysis.delete(`${prefix}${sourceId}`);
		}
		for (const derivative of derivatives) {
			if (typeof derivative.key === 'string') memory.videoDerivatives.delete(derivative.key);
		}
		return {
			status: 'detached',
			source: clone(source),
			...(sourceCleanup && { sourceCleanup }),
			mediaAsset: clone(mediaAsset),
			derivatives: Object.freeze(derivatives.map(clone)),
		};
	}

	#pendingCleanup(rows: Iterable<unknown>, sourceId: string, database: IDBDatabase | null): SourceStorageDeletionResult | null {
		const leases: MediaAssetStagingLease[] = [];
		for (const row of rows) {
			const lease = publishedDiscardForSource(row, sourceId);
			if (lease) leases.push(new MediaAssetStagingLease(this.#port, database, lease));
		}
		return leases.length ? { status: 'retry-cleanup', leases } : null;
	}
}

/** Fence publication and retain the OPFS ownership evidence for a failed or restarted discard. */
function revokeSourceStageInMemory(records: Map<string, unknown>, sourceToken: string): MediaAssetStagingLeaseRecord | null {
	const lease = findSourceStage(records.values(), sourceToken);
	if (lease && !lease.path) records.delete(lease.key);
	const revocation = sourceStageRevocation(sourceToken);
	records.set(revocation.key, revocation);
	return lease?.path ? lease : null;
}

/** Called in the same transaction that checks source metadata and deletes its stage chunks. */
async function revokeSourceStageInStore(store: IDBObjectStore, sourceToken: string): Promise<MediaAssetStagingLeaseRecord | null> {
	const lease = findSourceStage(await storedLeases(store), sourceToken);
	if (lease && !lease.path) await request(store.delete(lease.key));
	await request(store.put(sourceStageRevocation(sourceToken)));
	return lease?.path ? lease : null;
}

function findSourceStage(values: Iterable<unknown>, sourceToken: string): MediaAssetStagingLeaseRecord | null {
	let stage: MediaAssetStagingLeaseRecord | null = null;
	for (const value of values) {
		const lease = stagingLease(value);
		if (lease?.sourceId !== sourceToken) continue;
		if (stage) throw new MediaAssetStagingLeaseError();
		stage = lease;
	}
	return stage;
}

/** Record the exact detached path in the transaction that removes published metadata. */
function retirePublishedSourceInMemory(records: Map<string, unknown>, owner: string, path: string | undefined, sourceId: string) {
	if (path) assertPathCapacityInMemory(records);
	const lease = path && publishedDiscardLease(records.values(), owner, path, memoryState(records).generation, sourceId);
	if (lease) records.set(lease.key, lease);
	const revoked = sourceStageRevocation(owner);
	records.set(revoked.key, revoked);
	return lease || null;
}

async function retirePublishedSourceInStore(store: IDBObjectStore, owner: string, path: string | undefined, sourceId: string) {
	if (path) await assertPathCapacityInStore(store);
	const lease = path && publishedDiscardLease(
		await storedLeases(store), owner, path, (await storeState(store)).generation, sourceId,
	);
	if (lease) await request(store.add(lease));
	await request(store.put(sourceStageRevocation(owner)));
	return lease || null;
}

function publishedDiscardKey(owner: string): string {
	return `lease:${PUBLISHED_SOURCE_DISCARD_PREFIX}${owner}`;
}

function matchPublishedDiscard(value: unknown, owner: string, path: string | undefined) {
	const lease = stagingLease(value);
	return lease?.key === publishedDiscardKey(owner) && lease.sourceId === owner && lease.path === path && path ? lease : null;
}

function publishedDiscardLease(values: Iterable<unknown>, owner: string, path: string, generation: string, sourceId: string) {
	if (findSourceStage(values, owner)) throw new MediaAssetStagingLeaseError();
	return closedMediaAssetPathLease({
		...createLease(owner, { path }, `${PUBLISHED_SOURCE_DISCARD_PREFIX}${owner}`, generation, Date.now()), retiredSourceId: sourceId,
	});
}

/** Recover old detached paths without treating active stages or prefix-related source ids as authority. */
function publishedDiscardForSource(value: unknown, sourceId: string): MediaAssetStagingLeaseRecord | null {
	const lease = stagingLease(value);
	if (!lease?.path || lease.key !== publishedDiscardKey(lease.sourceId)) return null;
	if (lease.retiredSourceId !== undefined) return lease.retiredSourceId === sourceId ? lease : null;
	if (lease.sourceId === `legacy:${JSON.stringify([sourceId, lease.path])}`) return lease;
	const prefix = `${sourceId}:pending:write-`;
	return lease.sourceId.startsWith(prefix) && /^[a-z\d-]+$/iu.test(lease.sourceId.slice(prefix.length)) ? lease : null;
}

function assertNotDurablyReferenced(sourceId: string, projects: unknown[], revisions: unknown[], validate?: (project: unknown) => boolean): void {
	const retained = new Set<string>();
	for (const project of projects) collectProjectStorageKeys(project, retained, validate);
	for (const revision of revisions) collectProjectStorageKeys(asStorageRecord(revision)?.project, retained, validate);
	if (retained.has(sourceId)) throw new Error(`Source ${sourceId} is retained by a saved project or revision.`);
}

function asStorageRecord(value: unknown): StorageRecord | null {
	return value && typeof value === 'object' ? value as StorageRecord : null;
}

function deleteUnownedMemoryChunks(sources: Map<string, unknown>, chunks: Map<string, unknown>, token: StorageRecord['sourceToken']): void {
	if (!token) return;
	for (const source of sources.values()) if (asStorageRecord(source)?.sourceToken === token) return;
	for (const [key, value] of chunks) if (asStorageRecord(value)?.sourceToken === token) chunks.delete(key);
}

function hasOtherMemoryPathOwner(sources: Map<string, unknown>, sourceId: string, path: string): boolean {
	for (const [key, source] of sources) if (key !== sourceId && asStorageRecord(source)?.path === path) return true;
	return false;
}

function sourceDisposalOwner(source: StorageRecord): string {
	return source.sourceToken || `legacy:${JSON.stringify([source.id, source.path])}`;
}

/** Recovery can release one of its own generations after comparing the persisted envelope in the same transaction. */
function* otherRecoveryRows(
	rows: Iterable<unknown>, source: StorageRecord, envelope?: TakeCycleRecoveryEnvelope,
): Generator<unknown> {
	if (!envelope) { yield* rows; return; }
	if (envelope.state === 'committed' || !envelope.entries.some(({ stageReceipt }) => (
		stageReceipt.sourceId === source.id && stageReceipt.sourceToken === source.sourceToken
	))) throw new Error('The take cycle recovery envelope does not own this source generation.');
	const key = takeCycleRecoveryKey(envelope.projectFence.projectId);
	let current = false;
	for (const value of rows) {
		const row = asStorageRecord(value);
		if (row?.key === key && canonicalKeyValueComparison(row.value) === canonicalKeyValueComparison(envelope)) {
			current = true;
			continue;
		}
		yield value;
	}
	if (!current) throw new Error('The take cycle recovery envelope changed before source removal.');
}
