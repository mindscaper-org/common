/* SPDX-License-Identifier: AGPL-3.0-only */

import { LegacyAupBlockBudget, LEGACY_AUP_BLOCK_HARD_LIMITS } from './aup-legacy-block-budget.ts';
import { indexLegacyAupFiles, normalizedPath } from './aup-legacy-file-index.ts';
import { inspectLegacyAupManagedBlocks } from './aup-legacy.js';
import { isLegacyAupFile, isLegacyBlockFile } from './controller/shared/app-helpers.ts';

/** Prove that every selected block belongs to exactly one complete managed project. */
export async function planSelectedLegacyAupBatch(
	selected: readonly File[], assertCurrent: () => void,
): Promise<readonly (readonly File[])[] | null> {
	const projects = selected.filter(isLegacyAupFile);
	const blocks = selected.filter(isLegacyBlockFile);
	if (blocks.length + projects.length !== selected.length || blocks.length < projects.length
		|| selected.length > LEGACY_AUP_BLOCK_HARD_LIMITS.maximumSelectedFiles) return null;
	const flat = selected.every(file => !file.webkitRelativePath);
	const flatIndex = flat ? indexLegacyAupFiles(blocks, {}, null, new LegacyAupBlockBudget()) : null;
	const directories = flat ? null : groupSelectedBlocks(projects, blocks);
	const unclaimed = new Set(blocks);
	if (unclaimed.size !== blocks.length) return null;
	const packages: File[][] = [];
	for (const project of projects) {
		const companions = directories === null ? blocks : directories.get(parentPath(project.webkitRelativePath)) ?? [];
		try {
			const owned = await inspectLegacyAupManagedBlocks(project, companions, assertCurrent, flatIndex);
			assertCurrent();
			if (!owned || owned.some(block => !unclaimed.delete(block))) return null;
			packages.push([project, ...owned]);
		} catch (error) {
			assertCurrent();
			if (error instanceof Error && error.name === 'AbortError') throw error;
			return null;
		}
	}
	return unclaimed.size ? null : packages;
}

function groupSelectedBlocks(projects: readonly File[], blocks: readonly File[]): Map<string, File[]> {
	const directories = new Map<string, File[]>();
	for (const project of projects) {
		const parent = parentPath(project.webkitRelativePath);
		if (parent) directories.set(parent, []);
	}
	for (const block of blocks) {
		let parent = parentPath(block.webkitRelativePath);
		while (parent && !directories.has(parent)) parent = parentPath(parent);
		directories.get(parent)?.push(block);
	}
	return directories;
}

function parentPath(value: string): string {
	const path = normalizedPath(value);
	return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}
