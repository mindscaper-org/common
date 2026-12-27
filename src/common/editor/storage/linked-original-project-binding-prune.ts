/* SPDX-License-Identifier: AGPL-3.0-only */

import type { LinkedOriginalBinding, LinkedOriginalKind } from './linked-original-binding.ts';
import {
	readBoundedLinkedOriginalBindingRows,
	type LinkedOriginalBindingInventoryRow,
} from './linked-original-inventory.ts';
import { validateLinkedOriginalInventoryBinding } from './linked-original-repository-inventory.ts';
import { linkedOriginalProjectSourceKey } from './linked-original-project-source-reference.ts';
import {
	readMemoryLinkedOriginalProvisionalRootMatcher,
	readStoredLinkedOriginalProvisionalRootMatcher,
	type LinkedOriginalProvisionalRootInventory,
} from './linked-original-provisional-root.ts';
import type { LinkedOriginalLocatorReference } from './linked-original-repository.ts';
import type {
	LinkedOriginalTransientBindingReference,
} from './linked-original-transient-binding-reference.ts';

export interface LinkedOriginalProjectBindingPrunePlan {
	readonly bindingDeletionKeys: readonly string[];
	readonly rootDeletionKeys: readonly string[];
	readonly removedReferences: ReadonlyMap<string, LinkedOriginalLocatorReference>;
	readonly settledTransientBindings: readonly LinkedOriginalTransientBindingReference[];
}

/** Validate the complete memory inventory before planning binding/root deletion. */
export function planMemoryLinkedOriginalProjectBindingPrune(
	records: ReadonlyMap<string, unknown>,
	roots: ReadonlyMap<string, unknown>,
	projectId: string,
	durableSourceKeys: Pick<ReadonlySet<string>, 'has'>,
	retainedSourceKeys: ReadonlySet<string>,
	ownedTransientBindings: readonly LinkedOriginalTransientBindingReference[],
	managedKinds: ReadonlySet<LinkedOriginalKind>,
	maximumRecords: number,
	maximumReferences: number,
	maximumReachabilityRoots: number,
): LinkedOriginalProjectBindingPrunePlan {
	const matcher = readMemoryLinkedOriginalProvisionalRootMatcher(roots, maximumRecords);
	const rows: LinkedOriginalBindingInventoryRow[] = [];
	let count = 0;
	for (const [primaryKey, value] of records) {
		count += 1;
		if (count > maximumRecords) {
			throw new RangeError('Linked original project binding inventory exceeds its record limit.');
		}
		const binding = validateLinkedOriginalInventoryBinding(value, primaryKey);
		matcher.matchBinding(primaryKey, binding);
		rows.push(Object.freeze({ key: primaryKey, binding }));
	}
	return projectBindingPrunePlan(
		rows,
		matcher.inventory(),
		projectId,
		durableSourceKeys,
		retainedSourceKeys,
		ownedTransientBindings,
		managedKinds,
		maximumReferences,
		maximumReachabilityRoots,
	);
}

/** Validate the complete IndexedDB inventory before planning binding/root deletion. */
export async function planStoredLinkedOriginalProjectBindingPrune(
	store: IDBObjectStore,
	roots: IDBObjectStore,
	projectId: string,
	durableSourceKeys: Pick<ReadonlySet<string>, 'has'>,
	retainedSourceKeys: ReadonlySet<string>,
	ownedTransientBindings: readonly LinkedOriginalTransientBindingReference[],
	managedKinds: ReadonlySet<LinkedOriginalKind>,
	maximumRecords: number,
	maximumReferences: number,
	maximumReachabilityRoots: number,
): Promise<LinkedOriginalProjectBindingPrunePlan> {
	const matcher = await readStoredLinkedOriginalProvisionalRootMatcher(roots, maximumRecords);
	const rows = await readBoundedLinkedOriginalBindingRows(store, maximumRecords, {
		enumerationError: 'Could not enumerate linked original project bindings.',
		limitError: 'Linked original project binding inventory exceeds its record limit.',
	}, matcher.matchBinding);
	return projectBindingPrunePlan(
		rows,
		matcher.inventory(),
		projectId,
		durableSourceKeys,
		retainedSourceKeys,
		ownedTransientBindings,
		managedKinds,
		maximumReferences,
		maximumReachabilityRoots,
	);
}

/** Apply a complete two-map deletion plan with compensation on synchronous failure. */
export function applyMemoryLinkedOriginalProjectBindingPrune(
	bindings: Map<string, unknown>,
	roots: Map<string, unknown>,
	plan: LinkedOriginalProjectBindingPrunePlan,
): void {
	const mutations = [
		...plan.bindingDeletionKeys.map((key) => ({ records: bindings, key })),
		...plan.rootDeletionKeys.map((key) => ({ records: roots, key })),
	];
	const before = mutations.map(({ records, key }) => Object.freeze({
		records,
		key,
		had: records.has(key),
		value: records.get(key),
	}));
	try {
		for (const mutation of mutations) {
			if (!mutation.records.delete(mutation.key)) {
				throw new Error('A planned linked original binding/root disappeared before deletion.');
			}
		}
	} catch (error) {
		const failures: unknown[] = [error];
		for (let index = before.length - 1; index >= 0; index -= 1) {
			const prior = before[index];
			if (!prior) continue;
			try {
				if (prior.had) prior.records.set(prior.key, prior.value);
				else prior.records.delete(prior.key);
			} catch (rollbackError) { failures.push(rollbackError); }
		}
		if (failures.length === 1) throw error;
		throw new AggregateError(failures, 'Linked original binding/root deletion rollback failed.');
	}
}

function projectBindingPrunePlan(
	rows: readonly LinkedOriginalBindingInventoryRow[],
	rootInventory: LinkedOriginalProvisionalRootInventory,
	projectId: string,
	durableSourceKeys: Pick<ReadonlySet<string>, 'has'>,
	retainedSourceKeysValue: ReadonlySet<string>,
	ownedTransientBindings: readonly LinkedOriginalTransientBindingReference[],
	managedKinds: ReadonlySet<LinkedOriginalKind>,
	maximumReferences: number,
	maximumReachabilityRoots: number,
): LinkedOriginalProjectBindingPrunePlan {
	const retainedSourceKeys = new Set(retainedSourceKeysValue);
	const rootDeletionKeys = new Set(rootInventory.orphanRootKeys);
	const ownedBySource = new Map(ownedTransientBindings.map((owner) => [linkedOriginalProjectSourceKey(owner.kind, owner.sourceId), owner]));
	for (const { root } of rootInventory.pairs) {
		if (root.projectId !== projectId || !managedKinds.has(root.kind)) continue;
		const sourceKey = linkedOriginalProjectSourceKey(root.kind, root.sourceId);
		retainedSourceKeys.add(sourceKey);
		if (retainedSourceKeys.size > maximumReachabilityRoots) {
			throw new RangeError('Linked original project reachability exceeds its aggregate root limit.');
		}
		if (durableSourceKeys.has(sourceKey)
			|| ownedBySource.get(sourceKey)?.bindingToken === root.bindingToken) {
			rootDeletionKeys.add(root.key);
		}
	}

	const bindingDeletionKeys: string[] = [];
	const inventoryReferences = new Map<string, string>();
	const removedReferences = new Map<string, LinkedOriginalLocatorReference>();
	for (const { key, binding } of rows) {
		if (!managedKinds.has(binding.kind)) continue;
		addInventoryReference(inventoryReferences, binding, maximumReferences);
		if (binding.projectId !== projectId
			|| retainedSourceKeys.has(linkedOriginalProjectSourceKey(binding.kind, binding.sourceId))) continue;
		bindingDeletionKeys.push(key);
		const reference = locatorReference(binding);
		removedReferences.set(locatorReferenceKey(reference), reference);
	}
	return Object.freeze({
		bindingDeletionKeys: Object.freeze(bindingDeletionKeys.sort()),
		rootDeletionKeys: Object.freeze([...rootDeletionKeys].sort()),
		removedReferences,
		settledTransientBindings: Object.freeze([...ownedTransientBindings]),
	});
}

function addInventoryReference(
	references: Map<string, string>,
	binding: LinkedOriginalBinding,
	maximumReferences: number,
): void {
	const key = locatorReferenceKey(binding);
	const current = references.get(key);
	if (current !== undefined && current !== binding.locatorRevision) {
		throw new Error('Linked original project binding inventory contains conflicting locator revisions.');
	}
	references.set(key, binding.locatorRevision);
	if (references.size > maximumReferences) {
		throw new RangeError('Linked original project binding inventory exceeds its reference limit.');
	}
}

function locatorReference(binding: LinkedOriginalBinding): LinkedOriginalLocatorReference {
	return Object.freeze({
		kind: binding.kind,
		locatorId: binding.locatorId,
		locatorRevision: binding.locatorRevision,
	});
}

function locatorReferenceKey(value: Pick<LinkedOriginalBinding, 'kind' | 'locatorId'>): string {
	return JSON.stringify([value.kind, value.locatorId]);
}
