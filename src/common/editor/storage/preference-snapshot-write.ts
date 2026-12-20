/* SPDX-License-Identifier: AGPL-3.0-only */

import { request, transact } from '../../media/indexeddb.ts';
import { canonicalKeyValueComparison } from './key-value-canonical-comparison.ts';

type SettingIdentity = string | null;

/** Publish the current and compatibility settings in one transaction. Retry only an aborted, still-current write. */
export async function publishPreferenceSnapshot(database: IDBDatabase, records: readonly Readonly<{ key: string }>[]): Promise<void> {
	const admission: { before?: readonly SettingIdentity[] } = {};
	const write = (expected?: readonly SettingIdentity[]) => transact(database, 'settings', 'readwrite', async ({ settings }) => {
		const current = await Promise.all(records.map(async ({ key }) => storedSettingIdentity(await request(settings.get(key)))));
		if (expected?.some((identity, index) => identity !== current[index])) return false;
		if (current.every(identity => identity !== undefined)) admission.before = current;
		for (const record of records) settings.put(record);
		return true;
	});
	try {
		await write();
	} catch (error) {
		const before = admission.before;
		if (!before || !(error instanceof DOMException) || error.name !== 'AbortError' || !await write(before)) throw error;
	}
}

function storedSettingIdentity(value: unknown): SettingIdentity | undefined {
	if (value === undefined) return null;
	try { return canonicalKeyValueComparison(value); }
	catch { return undefined; }
}
