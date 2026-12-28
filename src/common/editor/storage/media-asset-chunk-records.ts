/* SPDX-License-Identifier: AGPL-3.0-only */

import { deleteByIndex, request, transact } from '../../media/indexeddb.ts';
import { canonicalMediaContentBlob } from '../../media/content-digest.ts';
import {
	MEDIA_ASSET_CHUNK_STORE_NAME,
	MEDIA_ASSET_CHUNK_TOKEN_INDEX_NAME,
} from './media-asset-chunk-schema.ts';
import type { MediaAssetStagingLease } from './media-asset-staging-repository.ts';
import { MEDIA_ASSET_STAGING_STORE_NAME } from './media-asset-staging-schema.ts';
import type { StorageRepositoryPort } from './repository-port.ts';

export { MEDIA_ASSET_CHUNK_STORE_NAME, MEDIA_ASSET_CHUNK_TOKEN_INDEX_NAME };

const MEDIA_ASSET_CHUNK_PAYLOAD_ENCODING = 'array-buffer-v1';

export interface MediaAssetChunkRecord extends Record<string, unknown> {
	readonly key: string;
	readonly sourceId: string;
	readonly mediaChunkToken: string;
	readonly index: number;
	readonly payload: Blob;
	readonly byteLength: number;
	readonly createdAt: number;
}

type MediaAssetChunkMetadata = Pick<MediaAssetChunkRecord, 'key' | 'sourceId' | 'mediaChunkToken' | 'index' | 'byteLength' | 'createdAt'>;
type EncodedMediaAssetChunk = MediaAssetChunkMetadata & Record<string, unknown> & { readonly payloadBytes: ArrayBuffer };
const bufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;

export interface MediaAssetChunkRead {
	readonly primaryKey: IDBValidKey;
	readonly value: unknown;
}

/** Dedicated fallback records for staged immutable media containers. */
export class MediaAssetChunkRecords {
	readonly #port: StorageRepositoryPort;

	constructor(port: StorageRepositoryPort) {
		this.#port = port;
	}

	async write(
		record: MediaAssetChunkRecord,
		capturedDatabase?: IDBDatabase | null,
		lease?: MediaAssetStagingLease,
	): Promise<void> {
		const normalized = mediaAssetChunkRecord(record);
		if (!normalized) throw new TypeError('A valid media asset chunk is required.');
		const database = capturedDatabase === undefined
			? await this.#port.database()
			: capturedDatabase;
		if (!database) {
			lease?.assertInMemory({ renew: true });
			this.#port.memory.mediaAssetChunks.set(normalized.key, cloneChunk(normalized));
			return;
		}
		const persisted = await encodePersistedChunk(normalized);
		const storeNames = lease
			? [MEDIA_ASSET_CHUNK_STORE_NAME, MEDIA_ASSET_STAGING_STORE_NAME]
			: [MEDIA_ASSET_CHUNK_STORE_NAME];
		await transact(database, storeNames, 'readwrite', async (stores) => {
			if (lease) await lease.assertInStore(stores[MEDIA_ASSET_STAGING_STORE_NAME], { renew: true });
			await request(stores[MEDIA_ASSET_CHUNK_STORE_NAME].put(persisted));
		});
	}

	async *chunks(token: string): AsyncGenerator<MediaAssetChunkRead> {
		const database = await this.#port.database();
		if (!database) {
			const count = [...this.#port.memory.mediaAssetChunks.values()]
				.filter((record) => mediaChunkToken(record) === token)
				.length;
			for (let index = 0; index < count; index += 1) {
				const primaryKey = mediaAssetChunkKey(token, index);
				yield {
					primaryKey,
					value: cloneValue(this.#port.memory.mediaAssetChunks.get(primaryKey)),
				};
			}
			return;
		}
		const count = await transact(database, MEDIA_ASSET_CHUNK_STORE_NAME, 'readonly', (stores) => (
			request(stores[MEDIA_ASSET_CHUNK_STORE_NAME]
				.index(MEDIA_ASSET_CHUNK_TOKEN_INDEX_NAME)
				.count(token))
		));
		for (let index = 0; index < count; index += 1) {
			const primaryKey = mediaAssetChunkKey(token, index);
			const value = await transact(database, MEDIA_ASSET_CHUNK_STORE_NAME, 'readonly', (stores) => (
				request(stores[MEDIA_ASSET_CHUNK_STORE_NAME].get(primaryKey))
			));
			yield { primaryKey, value: materializePersistedChunk(value) };
		}
	}

	async delete(
		token: string | null | undefined,
		capturedDatabase?: IDBDatabase | null,
	): Promise<void> {
		if (!token) return;
		const database = capturedDatabase === undefined
			? await this.#port.database()
			: capturedDatabase;
		if (!database) {
			for (const [key, value] of this.#port.memory.mediaAssetChunks) {
				if (mediaChunkToken(value) === token) this.#port.memory.mediaAssetChunks.delete(key);
			}
			return;
		}
		await transact(database, MEDIA_ASSET_CHUNK_STORE_NAME, 'readwrite', (stores) => (
			deleteByIndex(
				stores[MEDIA_ASSET_CHUNK_STORE_NAME].index(MEDIA_ASSET_CHUNK_TOKEN_INDEX_NAME),
				token,
			)
		));
	}

	async deleteOwned(token: string, sourceId: string): Promise<boolean> {
		const database = await this.#port.database();
		if (!database) {
			const matches = [...this.#port.memory.mediaAssetChunks.entries()]
				.filter(([, value]) => mediaChunkToken(value) === token);
			if (matches.some(([, value]) => mediaAssetChunkRecord(value)?.sourceId !== sourceId)) return false;
			for (const [key] of matches) this.#port.memory.mediaAssetChunks.delete(key);
			return true;
		}
		return deleteStoredOwnedMediaChunks(database, token, sourceId);
	}

	async deleteTailOwned(token: string, sourceId: string, firstIndex: number): Promise<boolean> {
		const database = await this.#port.database();
		if (!database) {
			const matches = [...this.#port.memory.mediaAssetChunks.entries()].filter(([, value]) => {
				const record = mediaAssetChunkRecord(value);
				return record?.mediaChunkToken === token && record.index >= firstIndex;
			});
			if (matches.some(([, value]) => mediaAssetChunkRecord(value)?.sourceId !== sourceId)) return false;
			for (const [key] of matches) this.#port.memory.mediaAssetChunks.delete(key);
			return true;
		}
		return deleteStoredOwnedMediaChunks(database, token, sourceId, firstIndex);
	}

	async cleanupStale(retainedTokens: ReadonlySet<string>, cutoff: number): Promise<void> {
		const { cleanupStaleMediaChunks } = await import('./media-asset-chunk-cleanup.ts');
		return cleanupStaleMediaChunks(this.#port, retainedTokens, cutoff);
	}
}

/** Remove one owned generation or its unacknowledged tail atomically. */
async function deleteStoredOwnedMediaChunks(
	database: IDBDatabase, token: string, sourceId: string, firstIndex = 0,
): Promise<boolean> {
	try {
		await transact(database, MEDIA_ASSET_CHUNK_STORE_NAME, 'readwrite', stores =>
			deleteOwnedChunks(stores[MEDIA_ASSET_CHUNK_STORE_NAME].index(MEDIA_ASSET_CHUNK_TOKEN_INDEX_NAME), token, sourceId, firstIndex));
		return true;
	} catch (error) {
		if (error instanceof MediaAssetChunkOwnershipError) return false;
		throw error;
	}
}

class MediaAssetChunkOwnershipError extends Error {}

function deleteOwnedChunks(index: IDBIndex, token: string, sourceId: string, firstIndex: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const cursorRequest = index.openCursor(token);
		cursorRequest.onerror = () => reject(cursorRequest.error || new Error('Could not enumerate media chunks.'));
		cursorRequest.onsuccess = () => {
			try {
				const cursor = cursorRequest.result;
				if (!cursor) { resolve(); return; }
				const record = mediaAssetChunkMetadata(cursor.value);
				if (record && record.index < firstIndex) { cursor.continue(); return; }
				if (!record || record.sourceId !== sourceId) {
					reject(new MediaAssetChunkOwnershipError('Media chunk ownership does not match its metadata.'));
					return;
				}
				cursor.delete();
				cursor.continue();
			} catch (error) { reject(error); }
		};
	});
}

export function mediaAssetChunkKey(token: string, index: number): string {
	return `${token}:${String(index).padStart(10, '0')}`;
}

export function mediaAssetChunkRecord(value: unknown): MediaAssetChunkRecord | null {
	return persistedMediaAssetChunkRecord(value);
}

function blobMediaAssetChunkRecord(value: object): MediaAssetChunkRecord | null {
	const record = value as Partial<MediaAssetChunkRecord>;
	let payload: Blob;
	try {
		payload = canonicalMediaContentBlob(record.payload);
	} catch {
		return null;
	}
	return validateMediaAssetChunkRecord(record, payload);
}

function validateMediaAssetChunkRecord(
	record: Partial<MediaAssetChunkRecord>,
	payload: Blob,
): MediaAssetChunkRecord | null {
	return hasValidChunkMetadata(record, payload.size) ? { ...record, payload } : null;
}

function hasValidChunkMetadata(record: Partial<MediaAssetChunkRecord>, actualByteLength: number): record is MediaAssetChunkMetadata {
	return typeof record.key === 'string'
		&& typeof record.sourceId === 'string'
		&& record.sourceId.length > 0
		&& typeof record.mediaChunkToken === 'string'
		&& Number.isSafeInteger(record.index)
		&& Number(record.index) >= 0
		&& Number.isSafeInteger(record.byteLength)
		&& record.byteLength === actualByteLength
		&& Number.isFinite(record.createdAt);
}

async function encodePersistedChunk(record: MediaAssetChunkRecord): Promise<Record<string, unknown>> {
	const payloadBytes = await record.payload.arrayBuffer();
	if (!(payloadBytes instanceof ArrayBuffer) || payloadBytes.byteLength !== record.byteLength) {
		throw new Error('Media asset chunk bytes changed before durable storage.');
	}
	const persisted: Record<string, unknown> = {
		...record,
		payloadEncoding: MEDIA_ASSET_CHUNK_PAYLOAD_ENCODING,
		payloadBytes,
	};
	delete persisted.payload;
	return persisted;
}

function mediaAssetChunkMetadata(value: unknown): MediaAssetChunkMetadata | null {
	if (!value || typeof value !== 'object') return null;
	return hasPersistedChunkEncoding(value) ? encodedMediaAssetChunk(value) : blobMediaAssetChunkRecord(value);
}

function encodedMediaAssetChunk(value: object): EncodedMediaAssetChunk | null {
	if (Object.hasOwn(value, 'payload')) return null;
	const record = value as Partial<MediaAssetChunkRecord> & { readonly payloadEncoding?: unknown; readonly payloadBytes?: unknown };
	if (record.payloadEncoding !== MEDIA_ASSET_CHUNK_PAYLOAD_ENCODING || !(record.payloadBytes instanceof ArrayBuffer)) return null;
	try {
		const byteLength = Reflect.apply(bufferByteLength, record.payloadBytes, []) as number;
		return hasValidChunkMetadata(record, byteLength) ? record as EncodedMediaAssetChunk : null;
	} catch { return null; }
}

function persistedMediaAssetChunkRecord(value: unknown): MediaAssetChunkRecord | null {
	if (!value || typeof value !== 'object') return null;
	if (!hasPersistedChunkEncoding(value)) return blobMediaAssetChunkRecord(value);
	const encoded = encodedMediaAssetChunk(value);
	if (!encoded) return null;
	const record: MediaAssetChunkRecord = { ...encoded, payload: new Blob([encoded.payloadBytes]) };
	delete record.payloadEncoding;
	delete record.payloadBytes;
	return record;
}

function materializePersistedChunk(value: unknown): unknown {
	const record = persistedMediaAssetChunkRecord(value);
	if (record) return record;
	return value && typeof value === 'object' && hasPersistedChunkEncoding(value) ? null : value;
}

function hasPersistedChunkEncoding(value: object): boolean {
	return Object.hasOwn(value, 'payloadEncoding') || Object.hasOwn(value, 'payloadBytes');
}

function cloneChunk(record: MediaAssetChunkRecord): MediaAssetChunkRecord {
	return { ...record };
}

function cloneValue(value: unknown): unknown {
	if (typeof globalThis.structuredClone === 'function') return globalThis.structuredClone(value);
	return value;
}

function mediaChunkToken(value: unknown): unknown {
	return value && typeof value === 'object' ? (value as Record<string, unknown>).mediaChunkToken : undefined;
}
