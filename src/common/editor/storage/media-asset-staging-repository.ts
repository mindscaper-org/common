/* SPDX-License-Identifier: AGPL-3.0-only */

import { request, transact } from '../../media/indexeddb.ts';
import {
	MEDIA_ASSET_STAGING_LEASE_MS,
	MEDIA_ASSET_STAGING_KIND_INDEX_NAME,
	MEDIA_ASSET_STAGING_STATE_KEY,
	MEDIA_ASSET_STAGING_STORE_NAME,
	type MediaAssetStagingLeaseRecord,
	type MediaAssetStagingStateRecord,
} from './media-asset-staging-schema.ts';
import type { StorageRepositoryPort } from './repository-port.ts';
import { hasStoredBinaryPathReference } from './media-binary-reference-query.ts';
import type { OpfsRepository } from './opfs-repository.ts';
import { normalizeOpfsWorkerPath } from './opfs-sync-worker-protocol.ts';
import { SOURCE_TOKEN_REFERENCE_INDEX_NAME } from './indexeddb-schema.ts';
import { acquireMediaAssetPathLeaseRecord, closedMediaAssetPathLease, MediaAssetStagingLeaseError,
	readMediaAssetPathLeaseSnapshot, sourceStageRevocationKey } from './media-asset-path-staging.ts';

export { MediaAssetStagingLeaseError } from './media-asset-path-staging.ts';

export interface MediaAssetStagingIdentity {
	readonly mediaChunkToken?: string;
	readonly path?: string;
}

export interface ActiveMediaAssetStaging {
	readonly mediaChunkTokens: ReadonlySet<string>;
	readonly paths: ReadonlySet<string>;
}

/** One writer-owned lease, fenced by a database-wide maintenance generation. */
export class MediaAssetStagingLease {
	readonly #port: StorageRepositoryPort;
	readonly #database: IDBDatabase | null;
	readonly #record: MediaAssetStagingLeaseRecord;

	constructor(
		port: StorageRepositoryPort,
		database: IDBDatabase | null,
		record: MediaAssetStagingLeaseRecord,
	) {
		this.#port = port;
		this.#database = database;
		this.#record = record;
	}

	async checkpoint(): Promise<void> {
		if (!this.#database) {
			this.assertInMemory({ renew: true });
			return;
		}
		await transact(this.#database, MEDIA_ASSET_STAGING_STORE_NAME, 'readwrite', async (stores) => {
			await this.assertInStore(stores[MEDIA_ASSET_STAGING_STORE_NAME], { renew: true });
		});
	}

	async release(): Promise<void> {
		if (!this.#database) {
			const current = this.#port.memory.mediaAssetStaging.get(this.#record.key);
			if (sameLease(current, this.#record)) this.#port.memory.mediaAssetStaging.delete(this.#record.key);
			return;
		}
		await transact(this.#database, MEDIA_ASSET_STAGING_STORE_NAME, 'readwrite', async (stores) => {
			const store = stores[MEDIA_ASSET_STAGING_STORE_NAME];
			const current = await request(store.get(this.#record.key));
			if (sameLease(current, this.#record)) await request(store.delete(this.#record.key));
		});
	}

	/** Retire only this lease once the body is absent or another reference owns it. */
	async discardPath(opfs: Pick<OpfsRepository, 'deletePathExact'>): Promise<void> {
		const { path, key } = this.#record;
		if (path && !await hasStoredBinaryPathReference(this.#port, path, key)) await opfs.deletePathExact(path);
		await this.release();
	}

	async assertInStore(
		store: IDBObjectStore,
		{ renew = false }: Readonly<{ renew?: boolean }> = {},
	): Promise<void> {
		const [stateValue, leaseValue, revoked] = await Promise.all([
			request(store.get(MEDIA_ASSET_STAGING_STATE_KEY)),
			request(store.get(this.#record.key)),
			request(store.get(sourceStageRevocationKey(this.#record.sourceId))),
		]);
		const state = stagingState(stateValue);
		const lease = stagingLease(leaseValue);
		const now = Date.now();
		if (!state
			|| revoked !== undefined
			|| !lease
			|| state.generation !== this.#record.generation
			|| !sameLease(lease, this.#record)
			|| lease.expiresAt <= now) throw new MediaAssetStagingLeaseError();
		if (renew) {
			await request(store.put({
				...lease,
				updatedAt: now,
				expiresAt: leaseExpiry(now),
			}));
		}
	}

	assertInMemory({ renew = false }: Readonly<{ renew?: boolean }> = {}): void {
		const records = this.#port.memory.mediaAssetStaging;
		const state = stagingState(records.get(MEDIA_ASSET_STAGING_STATE_KEY));
		const lease = stagingLease(records.get(this.#record.key));
		const now = Date.now();
		if (!state
			|| records.has(sourceStageRevocationKey(this.#record.sourceId))
			|| !lease
			|| state.generation !== this.#record.generation
			|| !sameLease(lease, this.#record)
			|| lease.expiresAt <= now) throw new MediaAssetStagingLeaseError();
		if (renew) records.set(this.#record.key, {
			...lease,
			updatedAt: now,
			expiresAt: leaseExpiry(now),
		});
	}

	async completeInStore(store: IDBObjectStore): Promise<void> {
		await this.assertInStore(store);
		await request(store.delete(this.#record.key));
	}

	completeInMemory(): void {
		this.assertInMemory();
		this.#port.memory.mediaAssetStaging.delete(this.#record.key);
	}
}

/** Durable retained-media staging ownership shared by every store instance. */
export class MediaAssetStagingRepository {
	readonly #port: StorageRepositoryPort;

	constructor(port: StorageRepositoryPort) {
		this.#port = port;
	}

	async acquire(
		sourceId: string,
		identity: MediaAssetStagingIdentity,
		database: IDBDatabase | null,
		{ checkPublished = false } = {},
	): Promise<MediaAssetStagingLease> {
		const now = Date.now();
		const leaseId = createId('media-lease');
		let record: MediaAssetStagingLeaseRecord;
		if (!database) {
			if (checkPublished) {
				for (const value of this.#port.memory.sources.values()) {
					if ((value as { sourceToken?: unknown } | null)?.sourceToken === sourceId) throw new MediaAssetStagingLeaseError();
				}
			}
			record = acquireMemoryLease(this.#port, sourceId, identity, leaseId, now);
		} else {
			const names = checkPublished ? ['sources', MEDIA_ASSET_STAGING_STORE_NAME] : MEDIA_ASSET_STAGING_STORE_NAME;
			record = await transact(database, names, 'readwrite', async (stores) => {
				if (checkPublished && await request(stores.sources.index(SOURCE_TOKEN_REFERENCE_INDEX_NAME).getKey(sourceId)) !== undefined) {
					throw new MediaAssetStagingLeaseError();
				}
				return acquireStoreLease(stores[MEDIA_ASSET_STAGING_STORE_NAME], sourceId, identity, leaseId, now);
			});
		}
		return new MediaAssetStagingLease(this.#port, database, record);
	}

	async acquirePath(sourceId: string, pathValue: string, database: IDBDatabase | null): Promise<MediaAssetStagingLease> {
		const path = normalizeOpfsWorkerPath(pathValue);
		if (!sourceId) throw new TypeError('A path lease requires a media source id.');
		const now = Date.now();
		const leaseId = createId('media-lease');
		if (!database) {
			let count = 0;
			for (const value of this.#port.memory.mediaAssetStaging.values()) {
				if (stagingLease(value)?.path && ++count >= 64) throw new RangeError('OPFS path staging exceeds its complete 64-entry inventory.');
			}
			return new MediaAssetStagingLease(this.#port, null, acquireMemoryLease(this.#port, sourceId, { path }, leaseId, now));
		}
		const record = await transact(database, MEDIA_ASSET_STAGING_STORE_NAME, 'readwrite', stores =>
			acquireMediaAssetPathLeaseRecord(stores[MEDIA_ASSET_STAGING_STORE_NAME], sourceId, path, leaseId, now));
		return new MediaAssetStagingLease(this.#port, database, record);
	}

	async activeIdentities(): Promise<ActiveMediaAssetStaging> {
		const now = Date.now();
		const database = await this.#port.database();
		if (!database) return activeMemoryIdentities(this.#port, now);
		return transact(database, MEDIA_ASSET_STAGING_STORE_NAME, 'readwrite', async (stores) => (
			activeStoreIdentities(stores[MEDIA_ASSET_STAGING_STORE_NAME], now)
		));
	}

	async isActive(identity: Partial<MediaAssetStagingIdentity>): Promise<boolean> {
		const active = await this.activeIdentities();
		return (typeof identity.path === 'string' && active.paths.has(identity.path))
			|| (typeof identity.mediaChunkToken === 'string'
				&& active.mediaChunkTokens.has(identity.mediaChunkToken));
	}

	invalidateMemory(): ActiveMediaAssetStaging {
		const records = this.#port.memory.mediaAssetStaging;
		const paths: MediaAssetStagingLeaseRecord[] = [];
		for (const value of records.values()) {
			if (!stagingLease(value)?.path) continue;
			if (paths.length === 64) throw new MediaAssetStagingLeaseError();
			paths.push(closedMediaAssetPathLease(value));
		}
		const invalidated = identitiesFrom(records.values());
		records.clear();
		for (const lease of paths) records.set(lease.key, lease);
		records.set(MEDIA_ASSET_STAGING_STATE_KEY, createState());
		return invalidated;
	}

	async invalidateStore(store: IDBObjectStore): Promise<ActiveMediaAssetStaging> {
		const paths = await readMediaAssetPathLeaseSnapshot(store);
		const invalidated = identitiesFrom(await storedLeases(store));
		await request(store.clear());
		for (const lease of paths.leases) await request(store.put(lease));
		await request(store.put(createState()));
		return invalidated;
	}
}

/** Fence publication and retain the OPFS ownership evidence for a failed or restarted discard. */
export function revokeSourceStageInMemory(records: Map<string, unknown>, sourceToken: string): MediaAssetStagingLeaseRecord | null {
	const lease = findSourceStage(records.values(), sourceToken);
	if (lease && !lease.path) records.delete(lease.key);
	const revocation = sourceStageRevocation(sourceToken);
	records.set(revocation.key, revocation);
	return lease?.path ? lease : null;
}

/** Called in the same transaction that checks source metadata and deletes its stage chunks. */
export async function revokeSourceStageInStore(store: IDBObjectStore, sourceToken: string): Promise<MediaAssetStagingLeaseRecord | null> {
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

function sourceStageRevocation(sourceId: string) {
	return { key: sourceStageRevocationKey(sourceId), kind: 'source-stage-revocation', sourceId };
}

/** Record the exact detached path in the transaction that removes published metadata. */
export function retirePublishedSourceInMemory(records: Map<string, unknown>, owner: string, path: string | undefined) {
	const lease = path && publishedDiscardLease(records.values(), owner, path, memoryState(records).generation);
	if (lease) records.set(lease.key, lease);
	const revoked = sourceStageRevocation(owner);
	records.set(revoked.key, revoked);
	return lease || null;
}

export async function retirePublishedSourceInStore(store: IDBObjectStore, owner: string, path: string | undefined) {
	const lease = path && publishedDiscardLease(
		await storedLeases(store), owner, path, (await storeState(store)).generation,
	);
	if (lease) await request(store.add(lease));
	await request(store.put(sourceStageRevocation(owner)));
	return lease || null;
}

export function publishedDiscardKey(owner: string): string {
	return `lease:published-discard:${owner}`;
}

export function matchPublishedDiscard(value: unknown, owner: string, path: string | undefined) {
	const lease = stagingLease(value);
	return lease?.key === publishedDiscardKey(owner) && lease.sourceId === owner && lease.path === path && path ? lease : null;
}

function publishedDiscardLease(values: Iterable<unknown>, owner: string, path: string, generation: string) {
	if (findSourceStage(values, owner)) throw new MediaAssetStagingLeaseError();
	return closedMediaAssetPathLease(createLease(owner, { path }, `published-discard:${owner}`, generation, Date.now()));
}

async function acquireStoreLease(
	store: IDBObjectStore,
	sourceId: string,
	identity: MediaAssetStagingIdentity,
	leaseId: string,
	now: number,
): Promise<MediaAssetStagingLeaseRecord> {
	if (await request(store.get(sourceStageRevocationKey(sourceId))) !== undefined) {
		throw new MediaAssetStagingLeaseError();
	}
	const state = await storeState(store);
	for (const value of await storedLeases(store)) {
		const lease = stagingLease(value);
		if (!lease) continue;
		if (!lease.path && (lease.generation !== state.generation || lease.expiresAt <= now)) {
			await request(store.delete(lease.key));
			continue;
		}
		if (lease.sourceId === sourceId) throw new Error(`Media source ${sourceId} already has an active staging lease.`);
	}
	const record = createLease(sourceId, identity, leaseId, state.generation, now);
	await request(store.put(record));
	return record;
}

function acquireMemoryLease(
	port: StorageRepositoryPort,
	sourceId: string,
	identity: MediaAssetStagingIdentity,
	leaseId: string,
	now: number,
): MediaAssetStagingLeaseRecord {
	const records = port.memory.mediaAssetStaging;
	if (records.has(sourceStageRevocationKey(sourceId))) throw new MediaAssetStagingLeaseError();
	const state = memoryState(records);
	for (const [key, value] of records) {
		const lease = stagingLease(value);
		if (!lease) continue;
		if (!lease.path && (lease.generation !== state.generation || lease.expiresAt <= now)) {
			records.delete(key);
			continue;
		}
		if (lease.sourceId === sourceId) throw new Error(`Media source ${sourceId} already has an active staging lease.`);
	}
	const record = createLease(sourceId, identity, leaseId, state.generation, now);
	records.set(record.key, record);
	return record;
}

async function activeStoreIdentities(
	store: IDBObjectStore,
	now: number,
): Promise<ActiveMediaAssetStaging> {
	const state = await storeState(store);
	const active: MediaAssetStagingLeaseRecord[] = [];
	for (const value of await storedLeases(store)) {
		const lease = stagingLease(value);
		if (!lease) continue;
		if (!lease.path && (lease.generation !== state.generation || lease.expiresAt <= now)) {
			await request(store.delete(lease.key));
		} else active.push(lease);
	}
	return identitiesFrom(active);
}

function activeMemoryIdentities(port: StorageRepositoryPort, now: number): ActiveMediaAssetStaging {
	const records = port.memory.mediaAssetStaging;
	const state = memoryState(records);
	const active: MediaAssetStagingLeaseRecord[] = [];
	for (const [key, value] of records) {
		const lease = stagingLease(value);
		if (!lease) continue;
		if (!lease.path && (lease.generation !== state.generation || lease.expiresAt <= now)) records.delete(key);
		else active.push(lease);
	}
	return identitiesFrom(active);
}

async function storeState(store: IDBObjectStore): Promise<MediaAssetStagingStateRecord> {
	const value = await request(store.get(MEDIA_ASSET_STAGING_STATE_KEY));
	if (value !== undefined) {
		const state = stagingState(value);
		if (!state) throw new Error('The media staging maintenance state is invalid.');
		return state;
	}
	const state = createState();
	await request(store.put(state));
	return state;
}

function storedLeases(store: IDBObjectStore): Promise<unknown[]> {
	return request(store.index(MEDIA_ASSET_STAGING_KIND_INDEX_NAME).getAll('lease'));
}

function memoryState(records: Map<string, unknown>): MediaAssetStagingStateRecord {
	const value = records.get(MEDIA_ASSET_STAGING_STATE_KEY);
	if (value !== undefined) {
		const state = stagingState(value);
		if (!state) throw new Error('The media staging maintenance state is invalid.');
		return state;
	}
	const state = createState();
	records.set(state.key, state);
	return state;
}

function createState(): MediaAssetStagingStateRecord {
	return { key: MEDIA_ASSET_STAGING_STATE_KEY, kind: 'state', generation: createId('media-generation') };
}

function createLease(
	sourceId: string,
	identity: MediaAssetStagingIdentity,
	leaseId: string,
	generation: string,
	now: number,
): MediaAssetStagingLeaseRecord {
	assertIdentity(identity);
	return {
		key: `lease:${leaseId}`,
		kind: 'lease',
		leaseId,
		generation,
		sourceId,
		mediaChunkToken: identity.mediaChunkToken,
		path: identity.path,
		createdAt: now,
		updatedAt: now,
		expiresAt: leaseExpiry(now),
	};
}

function identitiesFrom(values: Iterable<unknown>): ActiveMediaAssetStaging {
	const mediaChunkTokens = new Set<string>();
	const paths = new Set<string>();
	for (const value of values) {
		const lease = stagingLease(value);
		if (!lease) continue;
		if (lease.mediaChunkToken) mediaChunkTokens.add(lease.mediaChunkToken);
		if (lease.path) paths.add(lease.path);
	}
	return { mediaChunkTokens, paths };
}

function stagingState(value: unknown): MediaAssetStagingStateRecord | null {
	if (!value || typeof value !== 'object') return null;
	const record = value as Partial<MediaAssetStagingStateRecord>;
	return record.key === MEDIA_ASSET_STAGING_STATE_KEY
		&& record.kind === 'state'
		&& typeof record.generation === 'string'
		&& record.generation.length > 0
		? record as MediaAssetStagingStateRecord
		: null;
}

function stagingLease(value: unknown): MediaAssetStagingLeaseRecord | null {
	if (!value || typeof value !== 'object') return null;
	const record = value as Partial<MediaAssetStagingLeaseRecord>;
	return record.kind === 'lease'
		&& typeof record.leaseId === 'string'
		&& record.leaseId.length > 0
		&& record.key === `lease:${record.leaseId}`
		&& typeof record.generation === 'string'
		&& record.generation.length > 0
		&& typeof record.sourceId === 'string'
		&& record.sourceId.length > 0
		&& hasExactIdentity(record)
		&& Number.isFinite(record.createdAt)
		&& Number.isFinite(record.updatedAt)
		&& Number.isFinite(record.expiresAt)
		? record as MediaAssetStagingLeaseRecord
		: null;
}

function sameLease(value: unknown, expected: MediaAssetStagingLeaseRecord): boolean {
	const current = stagingLease(value);
	return Boolean(current
		&& current.key === expected.key
		&& current.leaseId === expected.leaseId
		&& current.generation === expected.generation
		&& current.sourceId === expected.sourceId
		&& current.mediaChunkToken === expected.mediaChunkToken
		&& current.path === expected.path);
}

function assertIdentity(identity: MediaAssetStagingIdentity): void {
	if (!hasExactIdentity(identity)) {
		throw new TypeError('A media staging lease requires exactly one chunk token or OPFS path.');
	}
}

function hasExactIdentity(value: Partial<MediaAssetStagingIdentity>): boolean {
	const hasToken = typeof value.mediaChunkToken === 'string' && value.mediaChunkToken.length > 0;
	const hasPath = typeof value.path === 'string' && value.path.length > 0;
	return hasToken !== hasPath;
}

function leaseExpiry(now: number): number {
	const expiresAt = now + MEDIA_ASSET_STAGING_LEASE_MS;
	if (!Number.isSafeInteger(expiresAt)) throw new RangeError('The media staging lease expiry is outside the safe range.');
	return expiresAt;
}

function createId(prefix: string): string {
	const random = globalThis.crypto?.randomUUID?.()
		?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
	return `${prefix}-${random}`;
}
