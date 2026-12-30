/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import { readCursorPage, readKeyCursorPage, request, transact } from '../../media/indexeddb.ts';
import { SOURCE_CHUNK_GEOMETRY_INDEX_NAME } from './indexeddb-schema.ts';
import { cloneChunk, type StorageRecord } from './media-records.ts';
import { matchesSourceChunkOwner } from './source-chunk-ownership.ts';
import { checkSourceOverridePosition } from './source-overlay-inventory.ts';
import type { StorageRepositoryPort } from './repository-port.ts';
import type { SourceChunkRecord } from './source-record-repository.ts';
import { selectStorageRecords } from './storage-record-projection.ts';
import { isNonEmptyString } from '../../foundation/scalar-admission.ts';

const PAGE_SIZE = 8;
const OWNER_PAGE_SIZE = 64;
const throwIfAborted = createAbortGuard('Audio source loading was cancelled.');

export interface SourceChunkEntry {
	readonly index: number;
	readonly frames: unknown;
	load(signal?: AbortSignal): SourceChunkRecord | Promise<SourceChunkRecord>;
}

interface SourceChunkPageEntry {
	readonly primaryKey: IDBValidKey;
	readonly chunk: SourceChunkEntry;
}

/** Inspect ordered geometry before choosing which PCM bodies to read. */
export async function* scanSourceChunks(
	port: StorageRepositoryPort, token: string, selective: boolean, signal?: AbortSignal,
): AsyncGenerator<SourceChunkEntry> {
	throwIfAborted(signal);
	const database = await port.database();
	throwIfAborted(signal);
	if (!database) {
		const rows = selectStorageRecords<SourceChunkRecord>(port.memory.sourceChunks.values(), record => record.sourceToken === token);
		rows.sort((left, right) => left.index - right.index);
		for (const record of rows) {
			throwIfAborted(signal);
			yield { index: record.index, frames: record.frames, load: () => cloneChunk(record) as SourceChunkRecord };
		}
		return;
	}
	let afterPrimaryKey: IDBValidKey | undefined;
	while (true) {
		throwIfAborted(signal);
		const page = await transact(database, 'sourceChunks', 'readonly', ({ sourceChunks }) =>
			readChunkPage(sourceChunks, database, token, afterPrimaryKey, selective));
		throwIfAborted(signal);
		for (const { chunk } of page) {
			throwIfAborted(signal);
			yield chunk;
		}
		if (page.length < PAGE_SIZE) return;
		afterPrimaryKey = page.at(-1)?.primaryKey;
	}
}

/** Keep the retained prefix and every deletion in one native transaction. */
export async function deleteSourceChunkTail(database: IDBDatabase, token: string, firstIndex: number): Promise<void> {
	await transact(database, 'sourceChunks', 'readwrite', async ({ sourceChunks }) => {
		let afterPrimaryKey: IDBValidKey | undefined;
		while (true) {
			const page = await readChunkPage(sourceChunks, database, token, afterPrimaryKey, true);
			await Promise.all(page.filter(({ chunk }) => chunk.index >= firstIndex)
				.map(({ primaryKey }) => request(sourceChunks.delete(primaryKey))));
			if (page.length < PAGE_SIZE) return;
			afterPrimaryKey = page.at(-1)?.primaryKey;
		}
	});
}

async function readChunkPage(
	store: IDBObjectStore, database: IDBDatabase, token: string, afterPrimaryKey: IDBValidKey | undefined, selective: boolean,
): Promise<SourceChunkPageEntry[]> {
	const geometry = selective && await readIndexedGeometryPage(store, database, token, afterPrimaryKey);
	if (geometry) return geometry;
	return readCursorPage(store.index('sourceToken'), {
		query: token, afterPrimaryKey, limit: PAGE_SIZE,
		project: (value, primaryKey) => {
			const record = value as SourceChunkRecord;
			return { primaryKey, chunk: { index: record.index, frames: record.frames, load: () => record } };
		},
	});
}

async function readIndexedGeometryPage(
	store: IDBObjectStore, database: IDBDatabase, token: string, afterPrimaryKey?: IDBValidKey,
): Promise<SourceChunkPageEntry[] | null> {
	const range = globalThis.IDBKeyRange;
	if (!range || (afterPrimaryKey !== undefined && typeof afterPrimaryKey !== 'string')
		|| !store.indexNames.contains(SOURCE_CHUNK_GEOMETRY_INDEX_NAME)) return null;
	// The second component follows primary-key order. Appending a NUL excludes
	// the previous string primary key, independent of the other components.
	const lower = afterPrimaryKey === undefined ? [token] : [token, `${afterPrimaryKey}\u0000`];
	const [owners, geometries] = await Promise.all([
		readKeyCursorPage(store.index('sourceToken'), { query: token, afterPrimaryKey, limit: PAGE_SIZE }),
		readKeyCursorPage(store.index(SOURCE_CHUNK_GEOMETRY_INDEX_NAME), {
			query: range.bound(lower, [token, []], false, true), limit: PAGE_SIZE,
		}),
	]);
	// Old or malformed rows can lack an indexable geometry. Match both
	// inventories in this transaction before trusting the projected page.
	if (owners.length !== geometries.length) return null;
	const page: SourceChunkPageEntry[] = [];
	for (const { key, primaryKey } of geometries) {
		if (!Array.isArray(key) || key.length !== 4 || key[0] !== token
			|| typeof primaryKey !== 'string' || primaryKey !== key[1]
			|| primaryKey !== owners[page.length]?.primaryKey) return null;
		const [, , index, frames] = key;
		if (typeof index !== 'number' || typeof frames !== 'number') return null;
		page.push({
			primaryKey,
			chunk: { index, frames, load: (signal) => loadIndexedChunk(database, token, primaryKey, index, frames, signal) },
		});
	}
	return page;
}

async function loadIndexedChunk(
	database: IDBDatabase, token: string, key: string, index: number, frames: number, signal?: AbortSignal,
): Promise<SourceChunkRecord> {
	throwIfAborted(signal);
	const record = await transact(database, 'sourceChunks', 'readonly', ({ sourceChunks }) =>
		request(sourceChunks.get(key))) as SourceChunkRecord | undefined;
	throwIfAborted(signal);
	if (!matchesSourceChunkOwner(record, key, token, index) || record.frames !== frames) {
		throw new Error('The stored audio source chunk changed after geometry selection.');
	}
	return record;
}

interface LocatedSourceChunk {
	readonly ownerIndex: number;
	readonly record: SourceChunkRecord;
}

type DetachSourceChunk = (record: SourceChunkRecord, ownsRecord: boolean) => SourceChunkRecord;

/** Read the newest candidate directly and use bounded key queries for older owners. */
export async function findFirstSourceChunk(
	port: StorageRepositoryPort, tokens: readonly string[], index: number, signal: AbortSignal | undefined,
	detachChunk: DetachSourceChunk, overlays?: readonly StorageRecord[],
): Promise<LocatedSourceChunk | null> {
	if (tokens.length > 4_094 || !Number.isSafeInteger(index) || index < 0
		|| tokens.some((token) => !isNonEmptyString(token))) {
		throw new RangeError('COW owner lookup requires bounded source generations and a valid chunk index.');
	}
	throwIfAborted(signal);
	if (!tokens.length) return null;
	const database = await port.database();
	throwIfAborted(signal);
	const suffix = String(index).padStart(10, '0');
	if (!database) {
		const chunks = port.memory.sourceChunks;
		let counts: ReadonlyMap<string, number> | undefined;
		for (const [ownerIndex, token] of tokens.entries()) {
			const key = `${token}:${suffix}`;
			const present = chunks.has(key);
			const expected = checkSourceOverridePosition(overlays?.[ownerIndex], index, present);
			if (present) return locateSourceChunk(chunks.get(key), key, token, index, ownerIndex, false, detachChunk);
			if (expected !== undefined) {
				counts ??= countMemorySourceChunks(chunks.values());
				assertOverrideCount(expected, counts.get(token) ?? 0);
			}
		}
		return null;
	}
	for (let offset = 0; offset < tokens.length; offset += OWNER_PAGE_SIZE) {
		throwIfAborted(signal);
		const found = await transact(database, 'sourceChunks', 'readonly', ({ sourceChunks }) =>
			readOwnerPage(sourceChunks, tokens, offset, index, suffix, signal, detachChunk, overlays));
		throwIfAborted(signal);
		if (found) return found;
	}
	return null;
}

async function readOwnerPage(
	store: IDBObjectStore, tokens: readonly string[], offset: number, index: number, suffix: string,
	signal: AbortSignal | undefined, detachChunk: DetachSourceChunk, overlays?: readonly StorageRecord[],
): Promise<LocatedSourceChunk | null> {
	const end = Math.min(tokens.length, offset + OWNER_PAGE_SIZE);
	const checkMiss = async (ownerIndex: number): Promise<void> => {
		const expected = checkSourceOverridePosition(overlays?.[ownerIndex], index, false);
		if (expected !== undefined) assertOverrideCount(expected, await request(store.index('sourceToken').count(tokens[ownerIndex])));
	};
	const readExact = async (ownerIndex: number): Promise<LocatedSourceChunk | null> => {
		const token = tokens[ownerIndex]!;
		const key = `${token}:${suffix}`;
		const value: unknown = await request(store.get(key));
		throwIfAborted(signal);
		if (value !== undefined) {
			checkSourceOverridePosition(overlays?.[ownerIndex], index, true);
			return locateSourceChunk(value, key, token, index, ownerIndex, true, detachChunk);
		}
		if (overlays) await checkMiss(ownerIndex);
		return null;
	};
	if (offset === 0) {
		const newest = await readExact(offset);
		if (newest) return newest;
		offset += 1;
	}
	if (offset === end) return null;
	if (offset + 1 === end) return readExact(offset);
	const keys = tokens.slice(offset, end).map(token => `${token}:${suffix}`);
	const matches = await Promise.all(keys.map(key => request(store.getKey(key))));
	throwIfAborted(signal);
	const position = matches.findIndex(key => key !== undefined);
	if (overlays) {
		const misses = position < 0 ? matches.length : position;
		await Promise.all(Array.from({ length: misses }, (_, position) => checkMiss(offset + position)));
		throwIfAborted(signal);
	}
	if (position < 0) return null;
	const key = keys[position]!;
	const ownerIndex = offset + position;
	checkSourceOverridePosition(overlays?.[ownerIndex], index, true);
	const record: unknown = await request(store.get(key));
	throwIfAborted(signal);
	return locateSourceChunk(record, key, tokens[ownerIndex]!, index, ownerIndex, true, detachChunk);
}

function countMemorySourceChunks(rows: Iterable<unknown>): Map<string, number> {
	const counts = new Map<string, number>();
	for (const row of rows) {
		const token = (row as Partial<SourceChunkRecord> | null)?.sourceToken;
		if (typeof token === 'string') counts.set(token, (counts.get(token) ?? 0) + 1);
	}
	return counts;
}

function assertOverrideCount(expected: number, actual: number): void {
	if (actual < expected) throw new Error('A derived source is missing stored replacement chunks.');
	if (actual > expected) throw new Error('A derived source has extra stored replacement chunks.');
}

function locateSourceChunk(
	record: unknown, key: string, token: string, index: number, ownerIndex: number, ownsRecord: boolean, detachChunk: DetachSourceChunk,
): LocatedSourceChunk {
	if (!matchesSourceChunkOwner(record, key, token, index)) {
		throw new Error('The COW owner record does not match its immutable source generation.');
	}
	return { ownerIndex, record: detachChunk(record, ownsRecord) };
}
