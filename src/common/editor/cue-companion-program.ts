/* SPDX-License-Identifier: AGPL-3.0-only */

import { AUDIO_EDITOR_LABEL_MAX_INPUT_BYTES } from './label-input-limits.ts';
import {
	AudioEditorCueImportError, parseAudioEditorCueProgram, readAudioEditorCueFiles, readAudioEditorCueText,
	type AudioEditorCueProgram, type AudioEditorCueTrack,
} from './cue-import.ts';

export interface SelectedCueProgram {
	readonly fileName: string;
	readonly title: string;
	readonly performer: string;
	readonly segments: readonly Readonly<{ file: File; tracks: readonly AudioEditorCueTrack[] }>[];
	readonly timelineStartFrame?: number;
}

export type SelectedCuePlan = Readonly<{ companions: readonly File[] }> & (
	| Readonly<{ program: SelectedCueProgram | null }>
	| Readonly<{ error: unknown }>
);

/** Resolve only files from the current user selection, in authored FILE order. */
export async function planSelectedCueProgram(cue: File, selected: readonly File[]): Promise<SelectedCuePlan> {
	let companions: readonly File[] = [];
	try {
		if (cue.size > AUDIO_EDITOR_LABEL_MAX_INPUT_BYTES) {
			throw new AudioEditorCueImportError('CUE data exceeds the configured input limit.', 'INPUT_LIMIT');
		}
		const text = readAudioEditorCueText(await cue.arrayBuffer(), { legacyTextEncoding: 'windows-1252' });
		const names = new Set(readAudioEditorCueFiles(text).flatMap(name => [name, name.split(/[\\/:]/u).at(-1)]));
		// Reserve selected basenames even if the full reference later fails admission.
		companions = selected.filter(file => names.has(file.name));
		const program = resolveSelectedCueProgram(cue, parseAudioEditorCueProgram(text), companions);
		return { companions: program ? companions : [], program };
	} catch (error) {
		return { companions, error };
	}
}

function resolveSelectedCueProgram(cue: File, program: AudioEditorCueProgram, selected: readonly File[]): SelectedCueProgram | null {
	const usedNames = new Set(program.tracks.map(track => track.fileIndex === null ? null : program.files[track.fileIndex]));
	if (program.files.length <= 1 && usedNames.size <= 1) return null;
	const tracksByFile = new Map<number, AudioEditorCueTrack[]>();
	for (const track of program.tracks) {
		if (track.fileIndex === null) throw unsupportedProgram();
		const tracks = tracksByFile.get(track.fileIndex) ?? [];
		const previous = tracks.at(-1);
		if (previous && previous.indexCdFrames > track.indexCdFrames) {
			throw new AudioEditorCueImportError('CUE track indexes must be chronological within each file.', 'NON_CHRONOLOGICAL_INDEX');
		}
		tracks.push(track);
		tracksByFile.set(track.fileIndex, tracks);
	}
	if (program.hasNonAudioTrack || program.hasDeclaredGap || tracksByFile.size !== program.files.length) throw unsupportedProgram();
	const selectedByName = new Map<string, File[]>();
	for (const file of selected) {
		const matches = selectedByName.get(file.name) ?? [];
		matches.push(file);
		selectedByName.set(file.name, matches);
	}
	const used = new Set<File>();
	const segments = program.files.map((name, index) => {
		const path = name.split(/[\\/]/u);
		const basename = path.at(-1)!;
		if (basename === '.' || path.some(part => part === '' || part === '..') || name.includes(':')
			|| Array.from(name).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
			throw new AudioEditorCueImportError('CUE FILE entries must name files from the current selection.', 'CUE_COMPANION_NAME');
		}
		const matches = selectedByName.get(basename);
		if (!matches?.length) throw new AudioEditorCueImportError(`Select the CUE companion ${name}.`, 'CUE_COMPANION_MISSING');
		const file = matches[0]!;
		if (matches.length !== 1 || used.has(file)) {
			throw new AudioEditorCueImportError(`The CUE companion ${name} is ambiguous.`, 'CUE_COMPANION_AMBIGUOUS');
		}
		used.add(file);
		return Object.freeze({ file, tracks: Object.freeze(tracksByFile.get(index)!) });
	});
	return Object.freeze({ fileName: cue.name, title: program.title, performer: program.performer, segments: Object.freeze(segments) });
}

export function sharedCueCompanionError(): AudioEditorCueImportError {
	return new AudioEditorCueImportError('A selected audio file belongs to more than one CUE programme.', 'CUE_COMPANION_AMBIGUOUS');
}

function unsupportedProgram(): AudioEditorCueImportError {
	return new AudioEditorCueImportError('Multi-file CUE import requires one distinct companion for each audio FILE section, with no separate gaps or data tracks.', 'CUE_PROGRAM_GEOMETRY');
}
