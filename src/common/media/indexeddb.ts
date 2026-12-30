/* SPDX-License-Identifier: AGPL-3.0-only */

import { byteViewOf } from '../foundation/data-view.ts';

const DEFAULT_INDEXEDDB_CURSOR_PAGE_SIZE = 8;

export const MAX_INDEXEDDB_CURSOR_PAGE_SIZE = 64;

export type IndexedDBCursorProjector<RecordValue> = (
	value: unknown,
	primaryKey: IDBValidKey,
) => RecordValue;

export async function transact<Result>(
	database: IDBDatabase,
	storeNames: string | readonly string[],
	mode: IDBTransactionMode,
	operation: (
		stores: Readonly<Record<string, IDBObjectStore>>,
		transaction: IDBTransaction,
	) => Result | Promise<Result>,
): Promise<Result> {
	const names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
	const transaction = database.transaction(names, mode);
	const stores = Object.fromEntries(names.map((name) => [name, transaction.objectStore(name)]));
	const completion = transactionCompletion(transaction);
	// Native completion can fail while the admitted operation still owns a held await.
	// Observe it now, then join and propagate the original completion below.
	void completion.catch(() => undefined);
	let result: Result;
	try {
		result = await operation(stores, transaction);
	} catch (error) {
		try { transaction.abort(); } catch { /* Transaction may already be inactive. */ }
		try { await completion; } catch { /* Preserve the operation's primary failure. */ }
		throw error;
	}
	await completion;
	return result;
}

export function request<Result>(idbRequest: IDBRequest<Result>): Promise<Result> {
	return new Promise((resolve, reject) => {
		idbRequest.onsuccess = () => resolve(idbRequest.result);
		idbRequest.onerror = () => reject(idbRequest.error || new Error('An IndexedDB request failed.'));
	});
}

interface IndexedDBCursorPageOptions {
	readonly query?: IDBValidKey | IDBKeyRange;
	readonly afterPrimaryKey?: IDBValidKey;
	readonly afterIndexKey?: IDBValidKey;
	readonly maximumPrimaryKey?: IDBValidKey;
	readonly exclusiveMaximum?: boolean;
	readonly limit?: number;
}

/**
 * Read a hard-capped cursor page without holding a transaction while a
 * consumer processes its results.
 */
export async function readCursorPage<RecordValue = unknown>(
	source: IDBObjectStore | IDBIndex,
	{ project = identityCursorValue<RecordValue>, ...options }: IndexedDBCursorPageOptions & {
		readonly project?: IndexedDBCursorProjector<RecordValue>;
	} = {},
): Promise<RecordValue[]> {
	return readProjectedCursorPage(source, source.openCursor(options.query), options,
		cursor => project(cursor.value, cursor.primaryKey));
}

/** Read the same bounded interval without materializing any row values. */
export async function readKeyCursorPage(
	source: IDBObjectStore | IDBIndex, options: IndexedDBCursorPageOptions = {},
): Promise<Readonly<{ key: IDBValidKey; primaryKey: IDBValidKey }>[]> {
	return readProjectedCursorPage(source, source.openKeyCursor(options.query), options,
		({ key, primaryKey }) => ({ key, primaryKey }));
}

function readProjectedCursorPage<Cursor extends IDBCursor, RecordValue>(
	source: IDBObjectStore | IDBIndex,
	cursorRequest: IDBRequest<Cursor | null>,
	{ afterPrimaryKey, afterIndexKey, maximumPrimaryKey, exclusiveMaximum = false, limit = DEFAULT_INDEXEDDB_CURSOR_PAGE_SIZE }: IndexedDBCursorPageOptions,
	project: (cursor: Cursor) => RecordValue,
): Promise<RecordValue[]> {
	const maximumRecords = Math.min(
		positiveInteger(limit, DEFAULT_INDEXEDDB_CURSOR_PAGE_SIZE),
		MAX_INDEXEDDB_CURSOR_PAGE_SIZE,
	);
	const fromIndex = 'objectStore' in source;
	return new Promise((resolve, reject) => {
		const records: RecordValue[] = [];
		cursorRequest.onerror = () => reject(cursorRequest.error || new Error('Could not enumerate IndexedDB records.'));
		cursorRequest.onsuccess = () => {
			try {
				const cursor = cursorRequest.result;
				if (!cursor || (maximumPrimaryKey !== undefined
					&& comparePrimaryKeys(cursor.primaryKey, maximumPrimaryKey) >= (exclusiveMaximum ? 0 : 1))) {
					resolve(records);
					return;
				}
				if (afterPrimaryKey !== undefined) {
					const indexOrder = afterIndexKey === undefined ? 0 : comparePrimaryKeys(cursor.key, afterIndexKey);
					const comparison = indexOrder || comparePrimaryKeys(cursor.primaryKey, afterPrimaryKey);
					if (comparison < 0) {
						if (fromIndex) {
							if (indexOrder < 0 && afterIndexKey !== undefined) cursor.continue(afterIndexKey);
							else if (typeof cursor.continuePrimaryKey === 'function') cursor.continuePrimaryKey(cursor.key, afterPrimaryKey);
							else cursor.continue();
						} else {
							cursor.continue(afterPrimaryKey);
						}
						return;
					}
					if (comparison === 0) {
						cursor.continue();
						return;
					}
				}
				records.push(project(cursor));
				if (records.length >= maximumRecords) resolve(records);
				else cursor.continue();
			} catch (error) {
				reject(error);
			}
		};
	});
}

export function transactionCompletion(transaction: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		// Request errors can bubble before abort or be handled; only the native
		// complete/abort events settle this transaction's ownership join.
		transaction.oncomplete = () => resolve();
		transaction.onabort = () => reject(transaction.error || new Error('The IndexedDB transaction was aborted.'));
	});
}

export function deleteByIndex(index: IDBIndex, key: IDBValidKey): Promise<void> {
	return new Promise((resolve, reject) => {
		const cursorRequest = index.openKeyCursor(key);
		cursorRequest.onerror = () => reject(cursorRequest.error || new Error('Could not enumerate IndexedDB records.'));
		cursorRequest.onsuccess = () => {
			const cursor = cursorRequest.result;
			if (!cursor) {
				resolve();
				return;
			}
			try {
				const deletion = index.objectStore.delete(cursor.primaryKey);
				deletion.onerror = () => reject(deletion.error || new Error('Could not delete an IndexedDB record.'));
				cursor.continue();
			} catch (error) {
				reject(error);
			}
		};
	});
}

function comparePrimaryKeys(left: IDBValidKey, right: IDBValidKey): number {
	if (typeof left === 'string' && typeof right === 'string') return scalarOrder(left, right);
	return globalThis.indexedDB?.cmp(left, right) ?? comparePortableKeys(left, right);
}

/** An injected database can run without a realm-global IDBFactory. */
function comparePortableKeys(left: IDBValidKey, right: IDBValidKey): number {
	const a = sortableKey(left), b = sortableKey(right);
	if (a.rank !== b.rank) return a.rank - b.rank;
	if (typeof a.value === 'number' || typeof a.value === 'string') return scalarOrder(a.value, b.value as number | string);
	const first = a.value, second = b.value as readonly IDBValidKey[] | Uint8Array;
	for (let index = 0; index < Math.min(first.length, second.length); index++) {
		const order = comparePortableKeys(first[index]!, second[index]!);
		if (order) return order;
	}
	return first.length - second.length;
}

function sortableKey(value: IDBValidKey): { rank: number; value: number | string | readonly IDBValidKey[] | Uint8Array } {
	if (typeof value === 'number') return { rank: 0, value };
	if (value instanceof Date) return { rank: 1, value: value.getTime() };
	if (typeof value === 'string') return { rank: 2, value };
	if (Array.isArray(value)) return { rank: 4, value };
	const bytes = ArrayBuffer.isView(value)
		? byteViewOf(value)
		: new Uint8Array(value);
	return { rank: 3, value: bytes };
}

function scalarOrder(left: number | string, right: number | string): number {
	return left === right ? 0 : left < right ? -1 : 1;
}

function positiveInteger(value: unknown, fallback: number): number {
	const number = Number(value);
	return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function identityCursorValue<RecordValue>(value: unknown): RecordValue {
	return value as RecordValue;
}
