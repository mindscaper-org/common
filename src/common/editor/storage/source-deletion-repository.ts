/* SPDX-License-Identifier: AGPL-3.0-only */

import { collectRecoverableProjectStorageKeys as collectProjectStorageKeys, assertSourceNotRecoveryRetained, assertStoredSourceNotRecoveryRetained } from './recovery-retention-roots.ts';
import {
	DERIVATIVE_CACHE_ENTRY_STORE_NAME,
	VIDEO_DERIVATIVE_STORE_NAME,
} from './derivative-cache-entry.ts';
import { deleteByIndex, request, transact } from '../../media/indexeddb.ts';
import { isOpfsPcmStorage, sameStoredSourceIdentity, type StorageRecord } from './media-records.ts';
import { SOURCE_TOKEN_REFERENCE_INDEX_NAME } from './indexeddb-schema.ts';
import { MEDIA_ASSET_STAGING_STORE_NAME } from './media-asset-staging-schema.ts';
import {
	matchPublishedDiscard, MediaAssetStagingLease, publishedDiscardKey,
	retirePublishedSourceInMemory, retirePublishedSourceInStore,
	revokeSourceStageInMemory, revokeSourceStageInStore,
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

export type SourceStorageDeletionResult =
	| { readonly status: 'retained'; readonly dependentSourceId: string }
	| {
		readonly status: 'detached';
		readonly source: StorageRecord | null;
		readonly mediaAsset: StorageRecord | null;
		readonly derivatives: readonly StorageRecord[];
	};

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
			'mediaAssets',
			CATALOG_ORIGINAL_ROOT_STORE_NAME,
			VIDEO_DERIVATIVE_STORE_NAME,
			DERIVATIVE_CACHE_ENTRY_STORE_NAME,
		], 'readwrite', async (stores) => {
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
			if (source) {
				sources.delete(sourceId);
				if (source.sourceToken) {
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
				mediaAsset: clone(mediaAsset),
				derivatives: Object.freeze(derivatives.map(clone)),
			};
		});
	}

	/** Detach the exact generation and preserve any outstanding physical cleanup. */
	async discardCurrentIfUnreferenced(expected: StorageRecord, owner: string): Promise<boolean | MediaAssetStagingLease> {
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
			assertSourceNotRecoveryRetained(sourceId, memory.analysis.values());
			assertNotDurablyReferenced(sourceId, [...memory.projects.values()], [...memory.revisions.values()], this.#port.validateProjectForRetention);
			const dependentSourceId = findMemoryDependentSourceId(memory.sources, sourceId);
			if (dependentSourceId !== null) {
				throw new Error(`Source ${sourceId} is retained by derived source ${dependentSourceId}.`);
			}
			const pending = revocable ? retirePublishedSourceInMemory(staging, owner, path) : null;
			memory.sources.delete(sourceId);
			if (!path && sourceToken && ![...memory.sources.values()].some(value => asStorageRecord(value)?.sourceToken === sourceToken)) {
				for (const [key, chunk] of memory.sourceChunks) {
					if (asStorageRecord(chunk)?.sourceToken === sourceToken) memory.sourceChunks.delete(key);
				}
			}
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
			await assertStoredSourceNotRecoveryRetained(sourceId, stores.analysis);
			assertNotDurablyReferenced(sourceId, projects, revisions, this.#port.validateProjectForRetention);
			const dependentSourceId = await findStoredDependentSourceId(sources, sourceId);
			if (dependentSourceId !== null) {
				throw new Error(`Source ${sourceId} is retained by derived source ${dependentSourceId}.`);
			}
			const pending = revocable ? await retirePublishedSourceInStore(staging, owner, path) : null;
			await request(sources.delete(sourceId));
			if (!path && sourceToken && await request(sources.index(SOURCE_TOKEN_REFERENCE_INDEX_NAME).getKey(sourceToken)) === undefined) {
				await deleteByIndex(stores.sourceChunks.index('sourceToken'), sourceToken);
			}
			return pending ?? true;
		});
		return typeof outstanding === 'boolean' ? outstanding : new MediaAssetStagingLease(this.#port, database, outstanding);
	}

	#detachMemory(sourceId: string): SourceStorageDeletionResult {
		const memory = this.#port.memory;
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
		if (source) {
			memory.sources.delete(sourceId);
			for (const [key, value] of memory.sourceChunks) {
				if (source.sourceToken && asStorageRecord(value)?.sourceToken === source.sourceToken) {
					memory.sourceChunks.delete(key);
				}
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
			mediaAsset: clone(mediaAsset),
			derivatives: Object.freeze(derivatives.map(clone)),
		};
	}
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
