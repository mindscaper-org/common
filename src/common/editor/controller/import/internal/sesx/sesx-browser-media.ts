/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortableRead } from '../../../../../foundation/abort-race.ts';
import { annotateFormatFileFailure } from '../../../../format-file-parser-failure.ts';
import type { SesxOpenOptions } from '../../../../sesx-format.ts';
import type { SesxAudioReference, SesxDocument } from '../../../../sesx-import.ts';

interface BrowserMediaRequirement {
	readonly id: string;
	readonly name: string;
	readonly reference: SesxAudioReference | undefined;
	readonly sourceEnd: number;
}

interface BrowserMediaPorts {
	readonly signal: AbortSignal;
	assertCurrent(): void;
	consume(reference: SesxAudioReference, file: File): Promise<number>;
	reportAmbiguity(reference: SesxAudioReference, ambiguous: boolean): void;
}

export async function resolveBrowserSesxMedia(
	fileName: string,
	document: SesxDocument,
	options: SesxOpenOptions,
	ports: BrowserMediaPorts,
): Promise<readonly File[] | null> {
	const pending = mediaRequirements(document);
	const references = [...pending.values()].flatMap(({ reference }) => reference ? [reference] : []);
	const claims = referenceNames(references);
	const examined = new Map<string, Set<File>>();
	const companions = new Set<File>();
	let selected = options.mediaFiles ?? [];
	while (pending.size) {
		ports.assertCurrent();
		if (selected.length) {
			const index = indexSelectedMedia(selected);
			for (const { id, reference, sourceEnd } of pending.values()) {
				if (!reference) continue;
				const { files, attributed } = mediaCandidates(reference, index, claims);
				for (const file of files) {
					if (companions.has(file)) continue;
					companions.add(file);
					options.onCompanion?.(file);
				}
				if (files.size > 1 || (files.size === 1 && !attributed)) {
					ports.reportAmbiguity(reference, true);
					continue;
				}
				const file = files.values().next().value;
				if (!file || examined.get(id)?.has(file)) continue;
				ports.reportAmbiguity(reference, false);
				addValue(examined, id, file);
				const frames = await ports.consume(reference, file);
				ports.assertCurrent();
				if (frames >= sourceEnd) pending.delete(id);
			}
		}
		if (!pending.size) break;
		const request = options.requestBrowserMedia;
		if (!request) {
			throw annotateFormatFileFailure(new Error('Open this Audition session in the desktop app to find its referenced audio.'),
				'sesx', 'EXTERNAL_MEDIA_REQUIRED');
		}
		const missingNames = Object.freeze([...pending.values()].map(({ name }) => name));
		const decision = await raceAbortableRead(() => request({ fileName, missingNames, signal: ports.signal }), ports.signal);
		ports.assertCurrent();
		if (decision.kind === 'cancel') return null;
		if (decision.kind === 'offline') break;
		selected = decision.files;
	}
	return Object.freeze([...companions]);
}

function mediaRequirements(document: SesxDocument): Map<string, BrowserMediaRequirement> {
	const result = new Map<string, BrowserMediaRequirement>();
	for (const { clips } of document.tracks) for (const clip of clips) {
		if (clip.offline) continue;
		const previous = result.get(clip.fileId);
		if (previous && previous.sourceEnd >= clip.sourceOutFrame) continue;
		const reference = document.files.get(clip.fileId);
		result.set(clip.fileId, {
			id: clip.fileId,
			name: reference?.name || clip.name || clip.fileId,
			reference,
			sourceEnd: clip.sourceOutFrame,
		});
	}
	return result;
}

function referenceNames(references: readonly SesxAudioReference[]) {
	const exact = new Map<string, Set<string>>();
	const folded = new Map<string, Set<string>>();
	for (const reference of references) {
		const identity = reference.relativePath || reference.absolutePath || reference.id;
		const name = reference.name.normalize('NFC');
		addValue(exact, name, identity);
		addValue(folded, name.toLowerCase(), identity);
	}
	return { exact, folded };
}

function indexSelectedMedia(files: readonly File[]) {
	const paths = new Map<string, Set<File>>();
	const exact = new Map<string, Set<File>>();
	const folded = new Map<string, Set<File>>();
	for (const file of files) {
		const name = file.name.normalize('NFC');
		addValue(exact, name, file);
		addValue(folded, name.toLowerCase(), file);
		const path = safeRelativePath(file.webkitRelativePath);
		if (!path || path.split('/').at(-1) !== name) continue;
		const root = path.indexOf('/');
		addValue(paths, path, file);
		// Directory pickers include the explicitly granted root in webkitRelativePath.
		if (root >= 0) addValue(paths, path.slice(root + 1), file);
	}
	return { paths, exact, folded };
}

const noCompanions: ReadonlySet<File> = new Set();

function mediaCandidates(
	reference: SesxAudioReference,
	index: ReturnType<typeof indexSelectedMedia>,
	claims: ReturnType<typeof referenceNames>,
): Readonly<{ files: ReadonlySet<File>; attributed: boolean }> {
	const path = safeRelativePath(reference.relativePath);
	const exactPath = path && index.paths.get(path);
	if (exactPath) return { files: exactPath, attributed: true };
	const name = safeRelativePath(reference.name);
	if (!name || name.includes('/')) return { files: noCompanions, attributed: false };
	const exactFiles = index.exact.get(name);
	const exactClaim = claims.exact.get(name);
	if (exactFiles) return { files: exactFiles, attributed: exactClaim?.size === 1 };
	const foldedName = name.toLowerCase();
	return { files: index.folded.get(foldedName) ?? noCompanions, attributed: claims.folded.get(foldedName)?.size === 1 };
}

function safeRelativePath(value: string | null | undefined): string | null {
	if (!value || value.length > 4096 || /^[a-z]:/iu.test(value)) return null;
	const parts = value.normalize('NFC').replaceAll('\\', '/').split('/').filter(part => part !== '.');
	if (parts.length > 32 || !parts.length || parts.some(part => !part || part === '..' || part.length > 255
		|| Array.from(part).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))) return null;
	return parts.join('/');
}

function addValue<Key, Value>(map: Map<Key, Set<Value>>, key: Key, value: Value): void {
	const values = map.get(key);
	if (values) values.add(value);
	else map.set(key, new Set([value]));
}
