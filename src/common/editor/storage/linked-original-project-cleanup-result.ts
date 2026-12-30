/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	linkedOriginalProjectSourceKey,
	readLinkedOriginalProjectSource,
} from './linked-original-project-source-reference.ts';
import type { LinkedOriginalProjectBindingPruneResult } from './linked-original-project-reachability-repository.ts';
import { normalizeLinkedOriginalTransientBindingReference } from './linked-original-transient-binding-reference.ts';
import { isNonArrayObject } from '../../foundation/non-array-object.ts';

type CleanupResult = Pick<LinkedOriginalProjectBindingPruneResult, 'removedLocatorReferences' | 'settledTransientBindings'>;

/** Validate the whole result before the coordinator consumes its exact settlements and locators. */
export function normalizeProjectBindingPruneResult(
	value: LinkedOriginalProjectBindingPruneResult | null,
): CleanupResult | null {
	if (value === null) return null;
	if (!isNonArrayObject(value)
		|| !Array.isArray(value.durableSourceReferences)
		|| !Array.isArray(value.removedLocatorReferences)
		|| !Array.isArray(value.settledTransientBindings)) {
		throw new TypeError('Linked-original project binding cleanup returned an invalid result.');
	}
	const durableKeys = new Set<string>();
	for (const source of value.durableSourceReferences) {
		const key = readLinkedOriginalProjectSource(source, linkedOriginalProjectSourceKey);
		if (durableKeys.has(key)) {
			throw new Error('Linked-original project binding cleanup returned duplicate durable sources.');
		}
		durableKeys.add(key);
	}
	const settledTransientBindings = [];
	const transientKeys = new Set<string>();
	for (const source of value.settledTransientBindings) {
		const reference = normalizeLinkedOriginalTransientBindingReference(source);
		const key = linkedOriginalProjectSourceKey(reference.kind, reference.sourceId);
		if (transientKeys.has(key)) {
			throw new Error('Linked-original project binding cleanup returned duplicate transient bindings.');
		}
		transientKeys.add(key);
		settledTransientBindings.push(reference);
	}
	return Object.freeze({
		removedLocatorReferences: Object.freeze([...value.removedLocatorReferences]),
		settledTransientBindings: Object.freeze(settledTransientBindings),
	});
}
