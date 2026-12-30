/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { isObjectValue } from '../../src/common/foundation/object-value.ts';

export function assertDeepFrozen(value: unknown): void {
	if (!value || typeof value !== 'object') return;
	assert.equal(Object.isFrozen(value), true);
	for (const child of Object.values(value)) assertDeepFrozen(child);
}

export function assertDeepFrozenGraph(value: unknown, seen = new Set<object>()): void {
	if (!isObjectValue(value) || seen.has(value)) return;
	seen.add(value);
	assert.equal(Object.isFrozen(value), true);
	for (const nested of Object.values(value)) assertDeepFrozenGraph(nested, seen);
}
