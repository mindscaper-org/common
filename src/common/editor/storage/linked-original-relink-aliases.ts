/* SPDX-License-Identifier: AGPL-3.0-only */
import { sameLinkedOriginalStorageContent, type LinkedOriginalBinding } from './linked-original-binding.ts';

/** One physical storage key keeps one exact locator while project copies retain their aliases. */
export function linkedOriginalRelinkAliases(
	previous: LinkedOriginalBinding | null,
	replacement: LinkedOriginalBinding,
	aliases: readonly LinkedOriginalBinding[],
	ownedPcm = false,
): readonly LinkedOriginalBinding[] {
	if (!previous) return [];
	if (ownedPcm && !sameLinkedOriginalStorageContent(previous, replacement)) {
		throw new Error('The linked original is retained as managed audio. Import the changed file as new media instead.');
	}
	const shared = aliases.filter(alias => alias.projectId !== replacement.projectId || alias.sourceId !== replacement.sourceId);
	if (shared.some(alias => !sameLinkedOriginalStorageContent(alias, replacement))) {
		throw new Error('The linked original is shared by another project. Import the changed file as new media instead.');
	}
	return shared;
}
