/* SPDX-License-Identifier: AGPL-3.0-only */

import type { LegacyAupBlockBudget } from './aup-legacy-block-budget.ts';
import { LegacyAupError } from './aup-legacy-xml.ts';

interface SelectedPath {
	readonly name?: string;
	readonly webkitRelativePath?: string;
}

interface SelectedFile extends SelectedPath {
	readonly size: number;
	arrayBuffer(): Promise<ArrayBuffer>;
}

interface FileIndex<File> {
	readonly exact: Map<string, Set<File>>;
	readonly basename: Map<string, Set<File>>;
}

interface Folder<File> {
	readonly path: string;
	readonly members: { readonly file: File; readonly relativePath: string }[];
}

/** Index only the authorized files. Audacity paths here are lookup keys for that selection. */
export function indexLegacyAupFiles<File extends SelectedFile>(values: Iterable<File>, project: SelectedPath,
	authoredDataDirectory: unknown, budget: LegacyAupBlockBudget) {
	if (!values || typeof values[Symbol.iterator] !== 'function') throw new TypeError('Legacy AUP block files must be iterable.');
	const all = emptyIndex<File>();
	const projectName = filenameOf(selectedPath(project.name));
	const fallbackName = projectName.replace(/\.aup$/iu, '');
	const names = [...new Set([directoryLabel(authoredDataDirectory), fallbackName ? `${fallbackName}_data` : ''].filter(Boolean))];
	const folders = new Map<string, Map<string, Folder<File>>>(names.map(name => [name.toLowerCase(), new Map()]));
	for (const file of values) {
		budget.admitSelectedFile();
		if (!file || typeof file.arrayBuffer !== 'function') continue;
		const name = normalizedPath(file.name);
		const path = selectedPath(file.webkitRelativePath);
		addPaths(all, file, [name, path.toLowerCase()]);
		const sections = path.split('/');
		const folded = sections.map(section => section.toLowerCase());
		for (const [label, matches] of folders) {
			const position = folded.indexOf(label);
			if (position < 0 || position === sections.length - 1) continue;
			const root = sections.slice(0, position + 1).join('/');
			const folder = matches.get(root) ?? { path: root, members: [] };
			folder.members.push({ file, relativePath: folded.slice(position + 1).join('/') });
			matches.set(root, folder);
		}
	}
	const selected = choosePackage(folders, names, selectedPath(project.webkitRelativePath));
	const [folder] = selected;
	const managed = folder ? emptyIndex<File>() : all;
	if (folder && selected.length === 1) for (const { file, relativePath } of folder.members) {
		addPaths(managed, file, [normalizedPath(file.name), normalizedPath(file.webkitRelativePath), relativePath]);
	}
	return {
		managedDataDirectory: selected.length === 1 ? folder?.path ?? null : null,
		managedDataFiles: folder && selected.length === 1 ? folder.members.map(({ file }) => file) : null,
		findBlock(filename: string): File | null {
			// Two copies without project-directory authority can contain individually unique blocks.
			// They must not be joined into a third edit.
			if (selected.length > 1) throw ambiguousMatch(filename, false, selected.length);
			return findFile(managed, filename, false);
		},
		findAlias(filename: string): File | null { return findFile(all, filename, true); },
	};
}

function emptyIndex<File>(): FileIndex<File> {
	return { exact: new Map(), basename: new Map() };
}

function choosePackage<File>(folders: ReadonlyMap<string, ReadonlyMap<string, Folder<File>>>, names: readonly string[],
	projectPath: string): readonly Folder<File>[] {
	if (projectPath.includes('/')) {
		const parent = projectPath.slice(0, projectPath.lastIndexOf('/') + 1);
		for (const name of names) {
			const siblingPath = parent + name;
			const matches = folders.get(name.toLowerCase());
			const sibling = matches?.get(siblingPath);
			if (sibling) return [sibling];
			const foldedSiblings = [...matches?.values() ?? []].filter(folder => folder.path.toLowerCase() === siblingPath.toLowerCase());
			if (foldedSiblings.length) return foldedSiblings;
		}
	}
	for (const name of names) {
		const matches = [...folders.get(name.toLowerCase())?.values() ?? []];
		if (matches.length) {
			const matchingSpelling = matches.filter(folder => filenameOf(folder.path) === name);
			return matchingSpelling.length ? matchingSpelling : matches;
		}
	}
	return [];
}

function addPaths<File>(index: FileIndex<File>, file: File, paths: readonly string[]): void {
	for (const path of paths) if (path) {
		addMatch(index.exact, path, file);
		addMatch(index.basename, filenameOf(path), file);
	}
}

function findFile<File extends SelectedFile>(files: FileIndex<File>, filename: string, alias: boolean): File | null {
	const normalized = normalizedPath(filename);
	const exact = files.exact.get(normalized);
	if (exact?.size) return onlyMatch(exact, filename, alias);
	const fallback = files.basename.get(filenameOf(normalized));
	if (!fallback?.size) return null;
	return onlyMatch(alias && fallback.size > 1 ? longestAliasPathMatches(fallback, normalized) : fallback, filename, alias);
}

function longestAliasPathMatches<File extends SelectedFile>(candidates: ReadonlySet<File>, reference: string): ReadonlySet<File> {
	const expected = reference.split('/').reverse();
	const matches = new Set<File>();
	let best = 0;
	for (const file of candidates) {
		const actual = normalizedPath(file.webkitRelativePath || file.name).split('/').reverse();
		let length = 0;
		while (length < actual.length && actual[length] === expected[length]) length++;
		if (length < best) continue;
		if (length > best) { matches.clear(); best = length; }
		matches.add(file);
	}
	return matches;
}

function addMatch<File>(index: Map<string, Set<File>>, key: string, file: File): void {
	const matches = index.get(key) ?? new Set<File>();
	matches.add(file);
	index.set(key, matches);
}

function onlyMatch<File>(matches: ReadonlySet<File>, filename: string, alias: boolean): File {
	if (matches.size > 1) throw ambiguousMatch(filename, alias, matches.size);
	return matches.values().next().value!;
}

function ambiguousMatch(filename: string, alias: boolean, matches: number): LegacyAupError {
	return new LegacyAupError(`Multiple selected files match ${alias ? 'the Audacity audio alias' : 'legacy block'} ${filename}.`,
		alias ? 'AMBIGUOUS_ALIAS_FILE' : 'AMBIGUOUS_BLOCK_FILE', { filename, matches });
}

function directoryLabel(value: unknown): string {
	const name = typeof value === 'string' ? selectedPath(value) : '';
	return !name.includes('/') && !name.includes(':') && name !== '.' && name !== '..' ? name : '';
}

function filenameOf(path: string): string { return path.slice(path.lastIndexOf('/') + 1); }

function selectedPath(value: unknown): string { return String(value || '').replaceAll('\\', '/'); }

export function normalizedPath(value: unknown): string { return selectedPath(value).toLowerCase(); }
