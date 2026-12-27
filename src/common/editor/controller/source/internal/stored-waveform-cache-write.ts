/* SPDX-License-Identifier: AGPL-3.0-only */

import { saveOptionalWaveformPeaks } from './optional-waveform-cache.ts';
import type { SourceLifecycleStore } from './source-lifecycle-types.d.ts';

interface WaveformWrites {
	readonly pending: Map<number, Promise<boolean>>;
	lastStarted: number;
	lastSaved: number;
	active: number;
}

const storeWrites = new WeakMap<object, Map<string, WaveformWrites>>();

/** An older activation may clean up only the write that still owns the cache row. */
export function beginStoredWaveformCacheWrite<Peaks>(
	store: Pick<SourceLifecycleStore<Peaks>, 'saveAnalysis' | 'deleteAnalysis'>,
	key: string,
	peaks: Peaks,
	signal?: AbortSignal,
) {
	let keys = storeWrites.get(store);
	if (!keys) {
		keys = new Map();
		storeWrites.set(store, keys);
	}
	let writes = keys.get(key);
	if (!writes) {
		writes = { pending: new Map(), lastStarted: 0, lastSaved: 0, active: 0 };
		keys.set(key, writes);
	}
	const group = writes;
	const sequence = ++group.lastStarted;
	group.active++;
	let rollbackCommittedWrite: (() => Promise<void>) | undefined;
	const saved = Promise.resolve().then(async () => {
		const success = await saveOptionalWaveformPeaks(() => store.saveAnalysis(key, peaks, {
			signal, onCommit: (rollback) => { rollbackCommittedWrite = rollback; },
		}));
		if (success) group.lastSaved = Math.max(group.lastSaved, sequence);
		group.pending.delete(sequence);
		return success;
	});
	group.pending.set(sequence, saved);
	return {
		saved,
		async rollback() {
			if (rollbackCommittedWrite) return rollbackCommittedWrite();
			while (group.lastSaved === sequence) {
				const newer: Promise<boolean>[] = [];
				for (const [other, result] of group.pending) {
					if (other > sequence) newer.push(result);
				}
				if (newer.length === 0) {
					await store.deleteAnalysis!(key);
					return;
				}
				await Promise.all(newer);
			}
		},
		release() {
			if (--group.active === 0) keys.delete(key);
		},
	};
}
