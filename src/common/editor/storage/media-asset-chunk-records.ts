/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import { deleteByIndex, request, transact } from '../../media/indexeddb.ts';
import { canonicalMediaContentBlob } from '../../media/content-digest.ts';
import { copyUint8ArrayToArrayBuffer } from './binary-copy.ts';
import {
	MEDIA_ASSET_CHUNK_STORE_NAME,
	MEDIA_ASSET_CHUNK_TOKEN_INDEX_NAME,
	MEDIA_ASSET_STREAM_CHUNK_BYTES,
} from './media-asset-chunk-schema.ts';
import type { MediaAssetStagingLease } from './media-asset-staging-repository.ts';
import { MEDIA_ASSET_STAGING_STORE_NAME } from './media-asset-staging-schema.ts';
import type { StorageRepositoryPort } from './repository-port.ts';
import { isObjectValue } from '../../foundation/object-value.ts';

export { MEDIA_ASSET_CHUNK_STORE_NAME, MEDIA_ASSET_CHUNK_TOKEN_INDEX_NAME };

const MEDIA_ASSET_CHUNK_PAYLOAD_ENCODING = 'array-buffer-v1';
const throwIfAborted = createAbortGuard('Media chunk verification was cancelled.');

interface MediaAssetChunkData<Payload extends Blob | ArrayBuffer | Uint8Array = Blob | ArrayBuffer> extends Record<string, unknown> {
	readonly key: string;
	readonly sourceId: string;
	readonly mediaChunkToken: string;
	readonly index: number;
	readonly payload: Payload;
	readonly byteLength: number;
	readonly createdAt: number;
}

export type MediaAssetChunkRecord = MediaAssetChunkData<Blob>;

type MediaAssetChunkMetadata = Pick<MediaAssetChunkRecord, 'key' | 'sourceId' | 'mediaChunkToken' | 'index' | 'byteLength' | 'createdAt'>;
type EncodedMediaAssetChunk = MediaAssetChunkMetadata & Record<string, unknown> & { readonly payloadBytes: ArrayBuffer };
const bufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;

export interface MediaAssetChunkRead {
	readonly primaryKey: IDBValidKey;
	readonly value: unknown;
}

interface ExpectedChunkInventory {
	readonly count: number;
	readonly errorMessage: string;
	readonly signal?: AbortSignal;
	readonly readAhead?: Readonly<{ sourceId: string; size: number }>;
}

interface ObservedChunkInventory {
	readonly onCount: (storedCount: number) => void;
	readonly signal?: AbortSignal;
}

type ChunkInventory = ExpectedChunkInventory | ObservedChunkInventory;

/** Dedicated fallback records for staged immutable media containers. */
export class MediaAssetChunkRecords {
	readonly #port: StorageRepositoryPort;

	constructor(port: StorageRepositoryPort) {
		this.#port = port;
	}

	async write(
		record: MediaAssetChunkRecord | MediaAssetChunkData<Uint8Array>,
		capturedDatabase?: IDBDatabase | null,
		lease?: MediaAssetStagingLease,
	): Promise<void> {
		const normalized = record.payload instanceof Uint8Array && !hasPersistedChunkEncoding(record)
			? validateMediaAssetChunkRecord(record, copyUint8ArrayToArrayBuffer(record.payload))
			: mediaAssetChunkData(record);
		if (!normalized) throw new TypeError('A valid media asset chunk is required.');
		const database = capturedDatabase === undefined
			? await this.#port.database()
			: capturedDatabase;
		if (!database) {
			lease?.assertInMemory({ renew: true });
			this.#port.memory.mediaAssetChunks.set(normalized.key, materializeChunk(normalized));
			return;
		}
		await this.#persist(database, normalized, lease);
	}

	/** The caller owns the verified snapshot of record.payload until the write settles. */
	async writeWithSnapshot(record: MediaAssetChunkRecord, bytes: ArrayBuffer): Promise<void> {
		const database = await this.#port.database();
		if (!database) return this.write(record, null);
		const normalized = bytes instanceof ArrayBuffer && validateMediaAssetChunkRecord(record, bytes);
		if (!normalized) throw new TypeError('A valid media asset chunk snapshot is required.');
		await this.#persist(database, normalized);
	}

	async #persist(database: IDBDatabase, normalized: MediaAssetChunkData, lease?: MediaAssetStagingLease): Promise<void> {
		const persisted = await encodePersistedChunk(normalized);
		const storeNames = lease
			? [MEDIA_ASSET_CHUNK_STORE_NAME, MEDIA_ASSET_STAGING_STORE_NAME]
			: [MEDIA_ASSET_CHUNK_STORE_NAME];
		await transact(database, storeNames, 'readwrite', async (stores) => {
			if (lease) await lease.assertInStore(stores[MEDIA_ASSET_STAGING_STORE_NAME], { renew: true });
			await request(stores[MEDIA_ASSET_CHUNK_STORE_NAME].put(persisted));
		});
	}

	/** Open exact chunk keys and leave body materialization to the owning reader. */
	async *chunks(token: string, inventory?: ChunkInventory): AsyncGenerator<MediaAssetChunkRead> {
		const signal = inventory?.signal;
		throwIfAborted(signal);
		const database = await this.#port.database();
		throwIfAborted(signal);
		if (!database) {
			let count = 0;
			for (const record of this.#port.memory.mediaAssetChunks.values()) {
				if (mediaChunkToken(record) === token) count += 1;
			}
			admitChunkCount(count, inventory);
			for (let index = 0; index < count; index += 1) {
				throwIfAborted(signal);
				const primaryKey = mediaAssetChunkKey(token, index);
				yield {
					primaryKey,
					value: cloneValue(this.#port.memory.mediaAssetChunks.get(primaryKey)),
				};
			}
			return;
		}

		const readAhead = inventory && 'readAhead' in inventory ? inventory.readAhead : undefined;
		let count = 0;
		let index = 0;
		do {
			throwIfAborted(signal);
			const page = await transact(database, MEDIA_ASSET_CHUNK_STORE_NAME, 'readonly', async stores => {
				const chunks = stores[MEDIA_ASSET_CHUNK_STORE_NAME];
				if (index === 0) {
					count = await request(chunks.index(MEDIA_ASSET_CHUNK_TOKEN_INDEX_NAME).count(token));
					throwIfAborted(signal);
					admitChunkCount(count, inventory);
				}
				return readStoredChunkPage(chunks, token, index, count, signal, readAhead);
			});
			for (const row of page) {
				throwIfAborted(signal);
				yield row;
			}
			throwIfAborted(signal);
			index += page.length;
		} while (index < count);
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
		return this.deleteTailOwned(token, sourceId, 0);
	}

	async deleteTailOwned(token: string, sourceId: string, firstIndex: number): Promise<boolean> {
		const database = await this.#port.database();
		if (database) return deleteStoredOwnedMediaChunks(database, token, sourceId, firstIndex);

		const records = this.#port.memory.mediaAssetChunks;
		const ownedKeys: string[] = [];
		for (const [key, value] of records) {
			if (mediaChunkToken(value) !== token) continue;
			const record = mediaAssetChunkMetadata(value);
			if (record && record.index < firstIndex) continue;
			if (!record || record.sourceId !== sourceId) return false;
			ownedKeys.push(key);
		}
		for (const key of ownedKeys) records.delete(key);
		return true;
	}

	async cleanupStale(retainedTokens: ReadonlySet<string>, cutoff: number): Promise<void> {
		const { cleanupStaleMediaChunks } = await import('./media-asset-chunk-cleanup.ts');
		return cleanupStaleMediaChunks(this.#port, retainedTokens, cutoff);
	}
}

async function readStoredChunkPage(
	store: IDBObjectStore, token: string, firstIndex: number, count: number,
	signal?: AbortSignal, readAhead?: ExpectedChunkInventory['readAhead'],
): Promise<MediaAssetChunkRead[]> {
	const page: MediaAssetChunkRead[] = [];
	const end = Math.min(count, firstIndex + (readAhead ? 2 : 1));
	for (let index = firstIndex; index < end; index += 1) {
		throwIfAborted(signal);
		const primaryKey = mediaAssetChunkKey(token, index);
		const value: unknown = await request(store.get(primaryKey));
		page.push({ primaryKey, value });
		if (readAhead && index + 1 < end) {
			// Only a validated byte-backed row can authorize opening another body in this page.
			const record = isObjectValue(value) ? encodedMediaAssetChunk(value) : null;
			const byteLength = Math.min(MEDIA_ASSET_STREAM_CHUNK_BYTES, readAhead.size - index * MEDIA_ASSET_STREAM_CHUNK_BYTES);
			if (!record || !matchesMediaAssetChunk(record, primaryKey, readAhead.sourceId, token, index, byteLength)) break;
		}
	}
	return page;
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
	const record = mediaAssetChunkData(value);
	return record && materializeChunk(record);
}

/** Convert a validated byte-backed chunk to an immutable Blob part when needed. */
export function mediaAssetChunkBlob(payload: Blob | ArrayBuffer): Blob {
	return payload instanceof ArrayBuffer ? new Blob([payload]) : payload;
}

function materializeChunk(record: MediaAssetChunkData): MediaAssetChunkRecord {
	if (!(record.payload instanceof ArrayBuffer)) return record as MediaAssetChunkRecord;
	return { ...record, payload: mediaAssetChunkBlob(record.payload) };
}

export function matchesMediaAssetChunk(
	record: MediaAssetChunkMetadata, primaryKey: IDBValidKey,
	sourceId: string, token: string, index: number, byteLength: number,
): boolean {
	return primaryKey === record.key
		&& record.key === mediaAssetChunkKey(token, index)
		&& record.sourceId === sourceId
		&& record.mediaChunkToken === token
		&& record.index === index
		&& byteLength > 0
		&& record.byteLength === byteLength;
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

function validateMediaAssetChunkRecord<Payload extends Blob | ArrayBuffer>(
	record: Partial<MediaAssetChunkMetadata>,
	payload: Payload,
): MediaAssetChunkData<Payload> | null {
	const byteLength = payload instanceof ArrayBuffer ? payload.byteLength : payload.size;
	return hasValidChunkMetadata(record, byteLength) ? { ...record, payload } : null;
}

function hasValidChunkMetadata(record: Partial<MediaAssetChunkMetadata>, actualByteLength: number): record is MediaAssetChunkMetadata {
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

async function encodePersistedChunk(record: MediaAssetChunkData): Promise<Record<string, unknown>> {
	const payloadBytes = record.payload instanceof ArrayBuffer ? record.payload : await record.payload.arrayBuffer();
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

/** Validate stored geometry and expose the existing bytes to the owning reader. */
export function mediaAssetChunkData(value: unknown): MediaAssetChunkData | null {
	if (!value || typeof value !== 'object') return null;
	if (!hasPersistedChunkEncoding(value)) return blobMediaAssetChunkRecord(value);
	const encoded = encodedMediaAssetChunk(value);
	if (!encoded) return null;
	const record: MediaAssetChunkData = { ...encoded, payload: encoded.payloadBytes };
	delete record.payloadEncoding;
	delete record.payloadBytes;
	return record;
}

function hasPersistedChunkEncoding(value: object): boolean {
	return Object.hasOwn(value, 'payloadEncoding') || Object.hasOwn(value, 'payloadBytes');
}

function cloneValue(value: unknown): unknown {
	if (typeof globalThis.structuredClone === 'function') return globalThis.structuredClone(value);
	return value;
}

function admitChunkCount(count: number, inventory?: ChunkInventory): void {
	if (!inventory) return;
	if ('onCount' in inventory) inventory.onCount(count);
	else if (count !== inventory.count) throw new Error(inventory.errorMessage);
}

function mediaChunkToken(value: unknown): unknown {
	return value && typeof value === 'object' ? (value as Record<string, unknown>).mediaChunkToken : undefined;
}
