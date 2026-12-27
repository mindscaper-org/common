/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortableRead } from '../../foundation/abort-race.ts';
import { request, transact } from '../../media/indexeddb.ts';
import type { StorageRepositoryPort } from './repository-port.ts';

export type KeyValueStoreName = 'settings' | 'analysis';

export interface KeyValueWriteOptions {
	readonly signal?: AbortSignal;
	/** Receives a rollback operation valid only for this exact committed write. */
	readonly onCommit?: (rollback: () => Promise<void>) => void;
}

export async function writeKeyValueRecord(
	port: StorageRepositoryPort,
	storeName: KeyValueStoreName,
	record: Readonly<{ key: string; generation: string | null }>,
	{ signal, onCommit }: KeyValueWriteOptions = {},
): Promise<void> {
	const database = signal
		? await raceAbortableRead(() => port.database(), signal, 'immediate')
		: await port.database();
	signal?.throwIfAborted();
	if (!database) {
		const values = port.memory[storeName];
		values.set(record.key, record);
		onCommit?.(() => {
			if (values.get(record.key) === record) values.delete(record.key);
			return Promise.resolve();
		});
		return;
	}
	let transaction: IDBTransaction | undefined;
	let cancelled = false;
	const abort = () => {
		if (!transaction) return;
		try { transaction.abort(); cancelled = true; }
		catch { /* The write already settled. */ }
	};
	signal?.addEventListener('abort', abort, { once: true });
	try {
		await transact(database, storeName, 'readwrite', (stores, active) => {
			transaction = active;
			signal?.throwIfAborted();
			stores[storeName].put(record);
		});
	} catch (error) {
		if (cancelled) signal?.throwIfAborted();
		throw error;
	} finally {
		signal?.removeEventListener('abort', abort);
	}
	onCommit?.(() => {
		if (record.generation === null) return Promise.resolve();
		return transact(database, storeName, 'readwrite', async (stores) => {
			const store = stores[storeName];
			const current: unknown = await request(store.get(record.key));
			if (current && typeof current === 'object' && 'generation' in current && current.generation === record.generation) {
				store.delete(record.key);
			}
		});
	});
}
