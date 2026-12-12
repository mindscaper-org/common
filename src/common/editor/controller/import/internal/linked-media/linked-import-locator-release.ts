/* SPDX-License-Identifier: AGPL-3.0-only */

import type { LinkedOriginalImportLocatorReference } from '../project-import-options.ts';
import type { ProjectImportRuntime } from '../project-import-runtime.ts';

type LinkedImportLocatorStore = Pick<ProjectImportRuntime['store'],
	'releaseLinkedOriginalLocator' | 'releaseLinkedVideoOriginalLocator'>;

export async function releaseUnusedLinkedImportLocator(
	store: LinkedImportLocatorStore,
	reference: LinkedOriginalImportLocatorReference,
): Promise<void> {
	const { locatorId, locatorRevision, kind } = reference;
	const locator = Object.freeze({ locatorId, locatorRevision });
	const released = kind === 'video'
		? await store.releaseLinkedVideoOriginalLocator(locator)
		: await store.releaseLinkedOriginalLocator({ ...locator, kind });
	if (released === false) throw new Error(`The unused linked-${kind} locator was not released.`);
}

export async function linkedImportErrorAfterRelease(
	error: unknown,
	references: readonly LinkedOriginalImportLocatorReference[],
	release: (reference: LinkedOriginalImportLocatorReference) => PromiseLike<unknown> | unknown,
	message: string,
): Promise<unknown> {
	const failures: unknown[] = [];
	for (const reference of references) {
		try { await release(reference); } catch (cleanupError) { failures.push(cleanupError); }
	}
	return failures.length ? new AggregateError([error, ...failures], message, { cause: error }) : error;
}
