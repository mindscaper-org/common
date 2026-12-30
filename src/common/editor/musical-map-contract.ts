/* SPDX-License-Identifier: AGPL-3.0-only */

import { isNonArrayObject } from '../foundation/non-array-object.ts';

type DataRecord = Record<string, unknown>;

export const HOLD_TEMPO_MAXIMUM_EVENTS = 4_096;
export const HOLD_TEMPO_MAXIMUM_BPM = 1_000;

const TEMPO_MAP_KEYS = new Set(['mode', 'events', 'opaqueExtensions']);
const TEMPO_EVENT_KEYS = new Set(['id', 'beat', 'bpm', 'samplePosition', 'opaqueExtensions']);

/** Reject implicit ramp/interpolation state; V10 tempo maps are hold-only. */
export function assertHoldTempoMapWireKeys(value: DataRecord): void {
	assertOnlyKeys(value, TEMPO_MAP_KEYS, 'tempoMap');
	if (!Array.isArray(value.events)) return;
	for (const [index, candidate] of value.events.entries()) {
		if (!isNonArrayObject(candidate)) continue;
		assertOnlyKeys(candidate as DataRecord, TEMPO_EVENT_KEYS, `tempoMap event ${index}`);
	}
}

function assertOnlyKeys(value: DataRecord, allowed: ReadonlySet<string>, name: string): void {
	const unsupported = Object.keys(value).find((key) => !allowed.has(key));
	if (unsupported) throw new RangeError(`${name} has unsupported field ${unsupported}.`);
}
