/* SPDX-License-Identifier: AGPL-3.0-only */
import { decodeProjectIdKey } from '../project-validation-primitives.ts';
import { readCursorPage, request, transact } from '../../media/indexeddb.ts';
import { canonicalKeyValueComparison } from './key-value-canonical-comparison.ts';
import { publishPreferenceSnapshot } from './preference-snapshot-write.ts';
import type { StorageRepositoryPort } from './repository-port.ts';
import { cloneStorageValue as clone } from './storage-clone.ts';

type KeyValueStoreName = 'settings' | 'analysis';
export type KeyValueWriteAdmission = (durable: boolean) => void;
export type KeyValueEntry = Readonly<{ present: false }> | Readonly<{ present: true; value: unknown }>;
const KEY_VALUE_INVENTORY_PAGE_SIZE = 64;
const MAXIMUM_KEY_VALUE_INVENTORY_RECORDS = 65_536;
const MAXIMUM_KEY_VALUE_PREFIX_RECORDS = 4_096;
const MAXIMUM_KEY_VALUE_ATOMIC_KEYS = 4_096;

export interface KeyValuePrefixRecord {
	readonly key: string;
	readonly projectId: string;
	readonly value: unknown;
}

/** Repository for one named key/value domain. */
export class KeyValueRepository {
	readonly #port: StorageRepositoryPort;
	readonly #storeName: KeyValueStoreName;

	constructor(port: StorageRepositoryPort, storeName: KeyValueStoreName) {
		this.#port = port;
		this.#storeName = storeName;
	}

	async put(key: string, value: unknown): Promise<unknown> {
		const record = entryRecord(key, value);
		const database = await this.#port.database();
		if (!database) this.#port.memory[this.#storeName].set(key, record);
		else await transact(database, this.#storeName, 'readwrite', (stores) => {
			stores[this.#storeName].put(record);
		});
		return clone(value);
	}

	async putPreferenceSnapshot(keys: readonly string[], value: unknown): Promise<void> {
		if (this.#storeName !== 'settings') throw new TypeError('Workspace preferences require the settings store.');
		const records = keys.map(key => entryRecord(key, value));
		const database = await this.#port.database();
		if (database) await publishPreferenceSnapshot(database, records);
		else for (const record of records) this.#port.memory.settings.set(record.key, record);
	}

	async putIfAbsent(key: string, value: unknown): Promise<boolean> {
		const record = entryRecord(key, value);
		const database = await this.#port.database();
		if (!database) {
			if (this.#port.memory[this.#storeName].has(key)) return false;
			this.#port.memory[this.#storeName].set(key, record);
			return true;
		}
		return transact(database, this.#storeName, 'readwrite', async (stores) => {
			const store = stores[this.#storeName];
			if (await request(store.get(key)) !== undefined) return false;
			store.put(record);
			return true;
		});
	}

	/** Atomically create one row only while an exact same-store ownership fence is current. */
	async putIfAbsentWhenCurrent(
		fenceKey: string,
		expectedFence: unknown,
		key: string,
		value: unknown,
	): Promise<boolean> {
		if (fenceKey === key) throw new Error('A conditional key/value creation needs a distinct fence key.');
		const expectedValue = canonicalKeyValueComparison(expectedFence);
		const record = entryRecord(key, value);
		const database = await this.#port.database();
		if (!database) {
			if (!sameStoredValue(this.#port.memory[this.#storeName].get(fenceKey), expectedValue)
				|| this.#port.memory[this.#storeName].has(key)) return false;
			this.#port.memory[this.#storeName].set(key, record);
			return true;
		}
		return transact(database, this.#storeName, 'readwrite', async (stores) => {
			const store = stores[this.#storeName];
			if (!sameStoredValue(await request(store.get(fenceKey)), expectedValue)
				|| await request(store.get(key)) !== undefined) return false;
			store.put(record);
			return true;
		});
	}

	/** Atomically create one row while advancing a distinct exact same-store inventory row. */
	async putIfAbsentAndUpdate(
		key: string,
		value: unknown,
		inventoryKey: string,
		expectedInventory: unknown | undefined,
		nextInventory: unknown,
	): Promise<boolean> {
		if (key === inventoryKey) throw new Error('An inventoried key/value creation needs distinct keys.');
		const expectedValue = expectedInventory === undefined
			? undefined
			: canonicalKeyValueComparison(expectedInventory);
		const record = entryRecord(key, value);
		const inventoryRecord = entryRecord(inventoryKey, nextInventory);
		const database = await this.#port.database();
		if (!database) {
			const inventory = this.#port.memory[this.#storeName].get(inventoryKey);
			if (this.#port.memory[this.#storeName].has(key)
				|| (expectedValue === undefined
					? inventory !== undefined
					: !sameStoredValue(inventory, expectedValue))) return false;
			this.#port.memory[this.#storeName].set(inventoryKey, inventoryRecord);
			this.#port.memory[this.#storeName].set(key, record);
			return true;
		}
		return transact(database, this.#storeName, 'readwrite', async (stores) => {
			const store = stores[this.#storeName];
			const [inventory, current] = await Promise.all([
				request(store.get(inventoryKey)),
				request(store.get(key)),
			]);
			if (current !== undefined || (expectedValue === undefined
				? inventory !== undefined
				: !sameStoredValue(inventory, expectedValue))) return false;
			store.put(inventoryRecord);
			store.put(record);
			return true;
		});
	}

	/** Atomically replace one exact row while creating a distinct durable intent row. */
	async replaceIfCurrentAndPutIfAbsent(
		key: string,
		expected: unknown,
		replacement: unknown,
		intentKey: string,
		intent: unknown,
		writeAdmission?: KeyValueWriteAdmission,
	): Promise<boolean> {
		if (key === intentKey) throw new Error('A conditional replacement needs a distinct intent key.');
		if (writeAdmission !== undefined && typeof writeAdmission !== 'function') throw new TypeError('Atomic key/value admission must be synchronous callable behavior.');
		const expectedValue = canonicalKeyValueComparison(expected);
		const replacementRecord = entryRecord(key, replacement);
		const intentRecord = entryRecord(intentKey, intent);
		const database = await this.#port.database();
		writeAdmission?.(database !== null);
		if (!database) {
			if (!sameStoredValue(this.#port.memory[this.#storeName].get(key), expectedValue)
				|| this.#port.memory[this.#storeName].has(intentKey)) return false;
			writeAdmission?.(false);
			this.#port.memory[this.#storeName].set(key, replacementRecord);
			this.#port.memory[this.#storeName].set(intentKey, intentRecord);
			return true;
		}
		return transact(database, this.#storeName, 'readwrite', async (stores) => {
			const store = stores[this.#storeName];
			const [current, currentIntent] = await Promise.all([
				request(store.get(key)),
				request(store.get(intentKey)),
			]);
			if (!sameStoredValue(current, expectedValue) || currentIntent !== undefined) return false;
			writeAdmission?.(true);
			store.put(replacementRecord);
			store.put(intentRecord);
			return true;
		});
	}

	async replaceIfCurrent(key: string, expected: unknown, replacement: unknown): Promise<boolean> {
		const expectedValue = canonicalKeyValueComparison(expected);
		const record = entryRecord(key, replacement);
		const database = await this.#port.database();
		if (!database) {
			const current = this.#port.memory[this.#storeName].get(key);
			if (!sameStoredValue(current, expectedValue)) return false;
			this.#port.memory[this.#storeName].set(key, record);
			return true;
		}
		return transact(database, this.#storeName, 'readwrite', async (stores) => {
			const store = stores[this.#storeName];
			const current = await request(store.get(key));
			if (!sameStoredValue(current, expectedValue)) return false;
			store.put(record);
			return true;
		});
	}

	/** Atomically replace one row only while a distinct exact same-store fence is current. */
	async replaceIfCurrentWhenCurrent(
		fenceKey: string,
		expectedFence: unknown,
		key: string,
		expected: unknown,
		replacement: unknown,
	): Promise<boolean> {
		if (fenceKey === key) throw new Error('A conditional key/value replacement needs a distinct fence key.');
		const expectedFenceValue = canonicalKeyValueComparison(expectedFence);
		const expectedValue = canonicalKeyValueComparison(expected);
		const record = entryRecord(key, replacement);
		const database = await this.#port.database();
		if (!database) {
			if (!sameStoredValue(this.#port.memory[this.#storeName].get(fenceKey), expectedFenceValue)
				|| !sameStoredValue(this.#port.memory[this.#storeName].get(key), expectedValue)) return false;
			this.#port.memory[this.#storeName].set(key, record);
			return true;
		}
		return transact(database, this.#storeName, 'readwrite', async (stores) => {
			const store = stores[this.#storeName];
			if (!sameStoredValue(await request(store.get(fenceKey)), expectedFenceValue)
				|| !sameStoredValue(await request(store.get(key)), expectedValue)) return false;
			store.put(record);
			return true;
		});
	}

	async deleteIfCurrent(key: string, expected: unknown): Promise<boolean> {
		const expectedValue = canonicalKeyValueComparison(expected);
		const database = await this.#port.database();
		if (!database) {
			const current = this.#port.memory[this.#storeName].get(key);
			if (!sameStoredValue(current, expectedValue)) return false;
			this.#port.memory[this.#storeName].delete(key);
			return true;
		}
		return transact(database, this.#storeName, 'readwrite', async (stores) => {
			const store = stores[this.#storeName];
			const current = await request(store.get(key));
			if (!sameStoredValue(current, expectedValue)) return false;
			store.delete(key);
			return true;
		});
	}

	/** Atomically delete one exact row while advancing a distinct exact same-store inventory row. */
	async deleteIfCurrentAndUpdate(
		key: string,
		expected: unknown,
		inventoryKey: string,
		expectedInventory: unknown,
		nextInventory: unknown,
	): Promise<boolean> {
		if (key === inventoryKey) throw new Error('An inventoried key/value deletion needs distinct keys.');
		const expectedValue = canonicalKeyValueComparison(expected);
		const expectedInventoryValue = canonicalKeyValueComparison(expectedInventory);
		const inventoryRecord = entryRecord(inventoryKey, nextInventory);
		const database = await this.#port.database();
		if (!database) {
			if (!sameStoredValue(this.#port.memory[this.#storeName].get(key), expectedValue)
				|| !sameStoredValue(
					this.#port.memory[this.#storeName].get(inventoryKey), expectedInventoryValue,
				)) return false;
			this.#port.memory[this.#storeName].delete(key);
			this.#port.memory[this.#storeName].set(inventoryKey, inventoryRecord);
			return true;
		}
		return transact(database, this.#storeName, 'readwrite', async (stores) => {
			const store = stores[this.#storeName];
			const [current, inventory] = await Promise.all([
				request(store.get(key)),
				request(store.get(inventoryKey)),
			]);
			if (!sameStoredValue(current, expectedValue)
				|| !sameStoredValue(inventory, expectedInventoryValue)) return false;
			store.delete(key);
			store.put(inventoryRecord);
			return true;
		});
	}

	/** Atomically retire bounded inventory-owned keys without materializing their stored values. */
	async deleteKeysIfCurrentAndUpdate(
		keys: readonly string[],
		inventoryKey: string,
		expectedInventory: unknown,
		nextInventory: unknown,
	): Promise<boolean> {
		const deletionKeys = boundedDistinctKeys(keys, inventoryKey);
		const expectedInventoryValue = canonicalKeyValueComparison(expectedInventory);
		const inventoryRecord = entryRecord(inventoryKey, nextInventory);
		const database = await this.#port.database();
		if (!database) {
			if (!sameStoredValue(
				this.#port.memory[this.#storeName].get(inventoryKey), expectedInventoryValue,
			)) return false;
			for (const key of deletionKeys) this.#port.memory[this.#storeName].delete(key);
			this.#port.memory[this.#storeName].set(inventoryKey, inventoryRecord);
			return true;
		}
		return transact(database, this.#storeName, 'readwrite', async (stores) => {
			const store = stores[this.#storeName];
			if (!sameStoredValue(await request(store.get(inventoryKey)), expectedInventoryValue)) return false;
			for (const key of deletionKeys) store.delete(key);
			store.put(inventoryRecord);
			return true;
		});
	}

	/** One point read preserves physical presence even when a retained wrapper has no value. */
	async readEntry(key: string): Promise<KeyValueEntry> {
		const database = await this.#port.database();
		let value: unknown;
		if (!database) {
			const rows = this.#port.memory[this.#storeName];
			if (!rows.has(key)) return Object.freeze({ present: false });
			value = rows.get(key);
		} else {
			value = await transact(database, this.#storeName, 'readonly', stores => request(stores[this.#storeName].get(key)));
			if (value === undefined) return Object.freeze({ present: false });
		}
		const descriptor = value !== null && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, 'value') : undefined;
		if (descriptor && !Object.hasOwn(descriptor, 'value')) throw new TypeError('A stored key/value wrapper requires an own data value.');
		return Object.freeze({ present: true, value: clone(descriptor?.value as unknown) });
	}

	async get(key: string): Promise<unknown> { return (await this.captureGeneration(key)).value; }

	/** Capture an admitted value and its private storage-write identity from one snapshot. */
	async captureGeneration(key: string): Promise<Readonly<{ value: unknown; generation: string | null }>> {
		const record = await this.#readEntry(key);
		return Object.freeze({ value: clone(record?.value), generation: entryGeneration(record) });
	}

	/** Fresh scalar ownership query; a legacy entry has no fast-path identity. */
	async getGeneration(key: string): Promise<string | null> { return entryGeneration(await this.#readEntry(key)); }

	async #readEntry(key: string): Promise<Readonly<{ value?: unknown; generation?: unknown }> | null> {
		const database = await this.#port.database();
		const value = !database
			? this.#port.memory[this.#storeName].get(key)
			: await transact(database, this.#storeName, 'readonly', (stores) => request(stores[this.#storeName].get(key)));
		return value && typeof value === 'object' ? value as { value?: unknown; generation?: unknown } : null;
	}

	async listByPrefix(prefix: string): Promise<readonly Readonly<KeyValuePrefixRecord>[]> {
		return this.listByPrefixGroups(prefix, () => prefix);
	}

	/** Scans once with an independent result bound for each selected key group. */
	async listByPrefixGroups(
		prefix: string,
		groupForKey: (key: string) => string | null,
	): Promise<readonly Readonly<KeyValuePrefixRecord>[]> {
		if (typeof prefix !== 'string' || !prefix.length) throw new TypeError('A key/value prefix is required.');
		const database = await this.#port.database();
		const matches: Readonly<KeyValuePrefixRecord>[] = [];
		const counts = new Map<string, number>();
		let scanned = 0;
		function selectKey(key: string): boolean {
			assertInventoryBound(++scanned);
			const group = groupForKey(key);
			if (group === null) return false;
			const count = (counts.get(group) ?? 0) + 1;
			assertPrefixBound(count);
			counts.set(group, count);
			return true;
		}
		function collect(value: unknown): void {
			const match = prefixRecord(value, prefix, selectKey);
			if (match) matches.push(match);
		}
		if (!database) {
			for (const value of this.#port.memory[this.#storeName].values()) collect(value);
			return Object.freeze(matches);
		}
		const upperBound = keyValuePrefixUpperBound(prefix);
		let afterPrimaryKey: IDBValidKey | undefined;
		while (true) {
			const query = keyValuePrefixRange(prefix, upperBound, afterPrimaryKey);
			const page = await transact(database, this.#storeName, 'readonly', (stores) => (
				readCursorPage<Readonly<{ primaryKey: IDBValidKey; value: unknown }>>(stores[this.#storeName], {
					query, afterPrimaryKey: query ? undefined : afterPrimaryKey,
					limit: KEY_VALUE_INVENTORY_PAGE_SIZE,
					project: (value, primaryKey) => Object.freeze({ primaryKey, value }),
				})
			));
			if (!page.length) return Object.freeze(matches);
			afterPrimaryKey = page.at(-1)!.primaryKey;
			for (const { value } of page) collect(value);
		}
	}

	/** Delete one owned namespace in bounded cursor pages without retaining its values. */
	async deleteByPrefix(prefix: string): Promise<number> {
		if (typeof prefix !== 'string' || !prefix.length) throw new TypeError('A key/value prefix is required.');
		const database = await this.#port.database();
		let deleted = 0;
		if (!database) {
			const entries = this.#port.memory[this.#storeName];
			for (const key of entries.keys()) {
				if (!key.startsWith(prefix)) continue;
				assertInventoryBound(deleted + 1);
				if (entries.delete(key)) deleted += 1;
			}
			return deleted;
		}
		const upperBound = keyValuePrefixUpperBound(prefix);
		let afterPrimaryKey: string | undefined;
		while (true) {
			const query = keyValuePrefixRange(prefix, upperBound, afterPrimaryKey);
			const limit = KEY_VALUE_INVENTORY_PAGE_SIZE - (query || afterPrimaryKey === undefined ? 0 : 2);
			const page = await transact(database, this.#storeName, 'readwrite', (stores) => (
				deletePrefixCursorPage(stores[this.#storeName], prefix, query, afterPrimaryKey, limit)
			));
			deleted += page.deleted;
			assertInventoryBound(deleted);
			if (page.done || !page.lastPrimaryKey) return deleted;
			afterPrimaryKey = page.lastPrimaryKey;
		}
	}

	async delete(key: string): Promise<void> {
		const database = await this.#port.database();
		if (!database) this.#port.memory[this.#storeName].delete(key);
		else await transact(database, this.#storeName, 'readwrite', (stores) => {
			stores[this.#storeName].delete(key);
		});
	}
}

function deletePrefixCursorPage(
	store: IDBObjectStore,
	prefix: string,
	query: IDBKeyRange | undefined,
	afterPrimaryKey: string | undefined,
	limit: number,
): Promise<Readonly<{
	deleted: number;
	done: boolean;
	lastPrimaryKey: string | null;
}>> {
	return new Promise((resolve, reject) => {
		let deleted = 0;
		let visited = 0;
		let lastPrimaryKey: string | null = null;
		const cursorRequest = query ? store.openCursor(query) : store.openCursor();
		cursorRequest.onerror = () => reject(cursorRequest.error || new Error('Could not purge key/value records.'));
		cursorRequest.onsuccess = () => {
			const cursor = cursorRequest.result;
			if (!cursor) {
				resolve(Object.freeze({ deleted, done: true, lastPrimaryKey }));
				return;
			}
			if (typeof cursor.primaryKey !== 'string') {
				reject(new TypeError('A key/value cursor primary key must be a string.'));
				return;
			}
			if (afterPrimaryKey !== undefined && cursor.primaryKey < afterPrimaryKey) {
				cursor.continue(afterPrimaryKey);
				return;
			}
			if (afterPrimaryKey !== undefined && cursor.primaryKey === afterPrimaryKey) {
				cursor.continue();
				return;
			}
			visited += 1;
			lastPrimaryKey = cursor.primaryKey;
			if (cursor.primaryKey.startsWith(prefix)) {
				store.delete(cursor.primaryKey);
				deleted += 1;
			}
			if (visited >= limit) {
				resolve(Object.freeze({ deleted, done: false, lastPrimaryKey }));
				return;
			}
			cursor.continue();
		};
	});
}

/** The next UTF-16 namespace excludes every key that shares this prefix. */
function keyValuePrefixUpperBound(prefix: string): string | undefined {
	for (let index = prefix.length - 1; index >= 0; index -= 1) {
		const unit = prefix.charCodeAt(index);
		if (unit < 0xffff) return `${prefix.slice(0, index)}${String.fromCharCode(unit + 1)}`;
	}
	return undefined;
}

function keyValuePrefixRange(
	prefix: string,
	upperBound: string | undefined,
	afterPrimaryKey: IDBValidKey | undefined,
): IDBKeyRange | undefined {
	const keyRange = globalThis.IDBKeyRange;
	if (!keyRange) return undefined;
	const lowerBound = afterPrimaryKey ?? prefix;
	const lowerOpen = afterPrimaryKey !== undefined;
	return upperBound === undefined ? keyRange.lowerBound(lowerBound, lowerOpen)
		: keyRange.bound(lowerBound, upperBound, lowerOpen, true);
}

function prefixRecord(
	value: unknown, prefix: string, selectKey: (key: string) => boolean,
): Readonly<KeyValuePrefixRecord> | null {
	const record = value && typeof value === 'object'
		? value as { readonly key?: unknown; readonly value?: unknown }
		: null;
	if (!record || typeof record.key !== 'string' || !record.key.startsWith(prefix) || !selectKey(record.key)) return null;
	return Object.freeze({
		key: record.key,
		projectId: decodeKeySuffix(record.key.slice(prefix.length)),
		value: clone(record.value),
	});
}

function decodeKeySuffix(value: string): string {
	try { return decodeProjectIdKey(value); }
	catch { return value; }
}

function assertInventoryBound(count: number): void {
	if (count > MAXIMUM_KEY_VALUE_INVENTORY_RECORDS) {
		throw new RangeError('Key/value inventory exceeds its complete-scan bound.');
	}
}

function assertPrefixBound(count: number): void {
	if (count > MAXIMUM_KEY_VALUE_PREFIX_RECORDS) {
		throw new RangeError('Key/value prefix inventory exceeds its result bound.');
	}
}

function boundedDistinctKeys(keys: readonly string[], excludedKey: string): readonly string[] {
	if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAXIMUM_KEY_VALUE_ATOMIC_KEYS) {
		throw new RangeError('A key/value atomic key set is outside its supported bound.');
	}
	if (typeof excludedKey !== 'string' || keys.some((key) => typeof key !== 'string'
		|| key === excludedKey) || new Set(keys).size !== keys.length) {
		throw new TypeError('A key/value atomic key set must contain distinct non-inventory keys.');
	}
	return Object.freeze([...keys]);
}

function sameStoredValue(value: unknown, expected: string): boolean {
	if (!value || typeof value !== 'object') return false;
	const record = value as { readonly value?: unknown };
	return canonicalKeyValueComparison(record.value) === expected;
}

function entryRecord(key: string, value: unknown) {
	return { key, value: clone(value), generation: globalThis.crypto?.randomUUID?.() ?? null };
}

function entryGeneration(record: Readonly<{ generation?: unknown }> | null): string | null {
	return typeof record?.generation === 'string' && record.generation.length > 0 ? record.generation : null;
}
