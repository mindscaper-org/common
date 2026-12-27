/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortableRead } from '../../foundation/abort-race.ts';
import { transact } from '../../media/indexeddb.ts';
import type { StorageRepositoryPort } from './repository-port.ts';

export type KeyValueStoreName = 'settings' | 'analysis';

export async function writeKeyValueRecord(
	port: StorageRepositoryPort,
	storeName: KeyValueStoreName,
	record: Readonly<{ key: string }>,
	signal?: AbortSignal,
): Promise<void> {
	const database = signal
		? await raceAbortableRead(() => port.database(), signal, 'immediate')
		: await port.database();
	signal?.throwIfAborted();
	if (!database) {
		port.memory[storeName].set(record.key, record);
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
}
