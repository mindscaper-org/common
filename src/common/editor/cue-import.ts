/* SPDX-License-Identifier: AGPL-3.0-only */

import { annotateFormatFileFailure } from './format-file-parser-failure.ts';

import { decodeBomMarkedUtf16 } from './bom-marked-text.ts';
import { AUDIO_EDITOR_LABEL_MAX_INPUT_CHARS } from './label-input-limits.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

export const CUE_CD_FRAMES_PER_SECOND = 75;
const DEFAULT_MAX_CUES = 4_096;

export type CueImportDestination = 'markers' | 'labels';

export interface AudioEditorCuePoint {
	readonly number: number;
	readonly title: string;
	readonly performer: string;
	readonly positionFrame: number;
}

export interface AudioEditorCueSheet {
	readonly title: string;
	readonly performer: string;
	readonly cues: readonly AudioEditorCuePoint[];
}

export interface AudioEditorCueParseOptions {
	readonly sampleRate: number;
	readonly maxInputChars?: number;
	readonly maxCues?: number;
	/** Ordinary Windows CUE writers may use ANSI when all titles fit it. */
	readonly legacyTextEncoding?: 'windows-1252';
}

export interface AudioEditorCueTrack extends Omit<AudioEditorCuePoint, 'positionFrame'> {
	readonly fileIndex: number | null;
	readonly indexCdFrames: number;
	readonly line: number;
}

export interface AudioEditorCueProgram {
	readonly title: string;
	readonly performer: string;
	readonly files: readonly string[];
	readonly tracks: readonly AudioEditorCueTrack[];
	readonly hasNonAudioTrack: boolean;
	readonly hasDeclaredGap: boolean;
}

export class AudioEditorCueImportError extends Error {
	readonly code: string;
	readonly details: Readonly<Record<string, unknown>>;

	constructor(message: string, code = 'INVALID_CUE_FILE', details: Readonly<Record<string, unknown>> = {}) {
		super(message);
		this.name = 'AudioEditorCueImportError';
		this.code = code;
		this.details = Object.freeze({ ...details });
		annotateFormatFileFailure(this, 'cue', code);
	}
}

interface PendingTrack {
	readonly number: number;
	readonly audio: boolean;
	readonly fileIndex: number | null;
	title: string;
	performer: string;
	index01: number | null;
	line: number;
}

/** Parse the single-file AUDIO program represented by a CUE sheet. */
export function parseAudioEditorCueSheet(
	input: string | Uint8Array | ArrayBuffer,
	options: AudioEditorCueParseOptions,
): AudioEditorCueSheet {
	const sampleRate = positiveSafeInteger(options?.sampleRate, 'sampleRate');
	const program = parseAudioEditorCueProgram(input, options);
	let audioFile: string | null | undefined;
	const cues: AudioEditorCuePoint[] = [];
	for (const track of program.tracks) {
		const file = track.fileIndex === null ? null : program.files[track.fileIndex]!;
		const location = { line: track.line, track: track.number };
		if (audioFile === undefined) audioFile = file;
		else if (file !== audioFile) {
			throw cueError('Select the CUE sheet and its audio files together to place cues from multiple files.', 'MULTI_FILE_UNSUPPORTED', location);
		}
		const positionFrame = cueIndexToSampleFrame(track.indexCdFrames, sampleRate, location);
		const previous = cues.at(-1);
		if (previous && positionFrame < previous.positionFrame) {
			throw cueError('CUE track indexes must be chronological.', 'NON_CHRONOLOGICAL_INDEX', location);
		}
		cues.push(Object.freeze({ number: track.number, title: track.title, performer: track.performer, positionFrame }));
	}
	return Object.freeze({ title: program.title, performer: program.performer, cues: Object.freeze(cues) });
}

export function cueIndexToSampleFrame(indexCdFrames: number, sampleRate: number, location: Readonly<Record<string, unknown>> = {}): number {
	const roundedFrame = (BigInt(indexCdFrames) * BigInt(sampleRate)
		+ BigInt(Math.floor(CUE_CD_FRAMES_PER_SECOND / 2))) / BigInt(CUE_CD_FRAMES_PER_SECOND);
	if (roundedFrame > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw cueError('A CUE timestamp exceeds the safe sample-frame range.', 'INVALID_TIMESTAMP', location);
	}
	return Number(roundedFrame);
}

/** Read FILE references and keep INDEX positions on their original CD clock. */
export function parseAudioEditorCueProgram(
	input: string | Uint8Array | ArrayBuffer,
	options: Omit<AudioEditorCueParseOptions, 'sampleRate'> = {},
): AudioEditorCueProgram {
	const maxCues = positiveSafeInteger(options?.maxCues ?? DEFAULT_MAX_CUES, 'maxCues');
	const text = readAudioEditorCueText(input, options);
	let albumTitle = '';
	let albumPerformer = '';
	let track: PendingTrack | null = null;
	let hasNonAudioTrack = false;
	let hasDeclaredGap = false;
	const files: string[] = [];
	const tracks: AudioEditorCueTrack[] = [];
	const trackNumbers = new Set<number>();

	const finishTrack = () => {
		if (!track?.audio) {
			track = null;
			return;
		}
		if (track.index01 === null) {
			throw cueError('An AUDIO track is missing INDEX 01.', 'MISSING_INDEX', {
				line: track.line,
				track: track.number,
			});
		}
		if (tracks.length >= maxCues) {
			throw cueError('The CUE sheet exceeds the configured track limit.', 'CUE_LIMIT', { limit: maxCues });
		}
		tracks.push(Object.freeze({
			number: track.number,
			title: track.title || `Track ${String(track.number).padStart(2, '0')}`,
			performer: track.performer || albumPerformer,
			fileIndex: track.fileIndex,
			indexCdFrames: track.index01,
			line: track.line,
		}));
		track = null;
	};

	for (const { keyword, value, lineNumber } of cueDirectives(text)) {
		if (keyword === 'FILE') {
			finishTrack();
			files.push(cueFileName(value, lineNumber));
			continue;
		}
		if (keyword === 'TRACK') {
			finishTrack();
			const match = value.match(/^(\d{1,3})\s+(\S+)$/u);
			if (!match) throw cueError('A CUE TRACK directive is malformed.', 'INVALID_TRACK', { line: lineNumber });
			const number = Number(match[1]);
			if (number < 1 || number > 999 || trackNumbers.has(number)) {
				throw cueError('CUE track numbers must be unique positive integers.', 'INVALID_TRACK', {
					line: lineNumber,
					track: number,
				});
			}
			trackNumbers.add(number);
			track = {
				number,
				audio: match[2]!.toUpperCase() === 'AUDIO',
				fileIndex: files.length ? files.length - 1 : null,
				title: '',
				performer: '',
				index01: null,
				line: lineNumber,
			};
			if (!track.audio) hasNonAudioTrack = true;
			continue;
		}
		if (keyword === 'TITLE') {
			const title = cueText(value, lineNumber, 'TITLE');
			if (track) track.title = title;
			else albumTitle = title;
			continue;
		}
		if (keyword === 'PERFORMER') {
			const performer = cueText(value, lineNumber, 'PERFORMER');
			if (track) track.performer = performer;
			else albumPerformer = performer;
			continue;
		}
		if (keyword === 'INDEX' && track?.audio) {
			const match = value.match(/^(\d{1,2})\s+(\S+)$/u);
			if (!match) throw cueError('A CUE INDEX directive is malformed.', 'INVALID_INDEX', { line: lineNumber });
			if (Number(match[1]) !== 1) continue;
			const frame = parseCdFrame(match[2]!, lineNumber);
			if (track.index01 !== null && track.index01 !== frame) {
				throw cueError('An AUDIO track has more than one INDEX 01.', 'DUPLICATE_INDEX', { line: lineNumber });
			}
			track.index01 = frame;
		}
		if ((keyword === 'PREGAP' || keyword === 'POSTGAP') && !/^0+:00:00$/u.test(value.trim())) hasDeclaredGap = true;
	}
	finishTrack();
	return Object.freeze({
		title: albumTitle,
		performer: albumPerformer,
		files: Object.freeze(files),
		tracks: Object.freeze(tracks),
		hasNonAudioTrack,
		hasDeclaredGap,
	});
}

/** Scan the same FILE grammar even if a later programme directive is malformed. */
export function readAudioEditorCueFiles(text: string): readonly string[] {
	const files: string[] = [];
	for (const { keyword, value, lineNumber } of cueDirectives(text)) {
		if (keyword !== 'FILE') continue;
		try {
			files.push(cueFileName(value, lineNumber));
		} catch (error) {
			// The complete parser reports malformed FILE directives after valid claims have been collected.
			if (!(error instanceof AudioEditorCueImportError)) throw error;
		}
	}
	return files;
}

function* cueDirectives(text: string) {
	for (const [index, rawLine] of text.split('\n').entries()) {
		const line = rawLine.trim();
		if (!line || /^REM(?:\s|$)/iu.test(line)) continue;
		const command = line.match(/^(\S+)(?:\s+(.*))?$/u);
		if (!command) continue;
		yield { keyword: command[1]!.toUpperCase(), value: command[2] ?? '', lineNumber: index + 1 };
	}
}

export function readAudioEditorCueText(
	input: string | Uint8Array | ArrayBuffer,
	options: Pick<AudioEditorCueParseOptions, 'maxInputChars' | 'legacyTextEncoding'>,
): string {
	const maximum = positiveSafeInteger(options.maxInputChars ?? AUDIO_EDITOR_LABEL_MAX_INPUT_CHARS, 'maxInputChars');
	let text: string;
	if (typeof input === 'string') text = input;
	else if (input instanceof Uint8Array || input instanceof ArrayBuffer) {
		try {
			text = decodeBomMarkedUtf16(input) ?? new TextDecoder('utf-8', { fatal: true }).decode(input);
		} catch (error) {
			if (!options.legacyTextEncoding) throw cueError('CUE data is not valid UTF-8.', 'INVALID_UTF8', {}, error);
			text = new TextDecoder(options.legacyTextEncoding).decode(input);
		}
	} else throw new TypeError('CUE data must be a string, Uint8Array, or ArrayBuffer.');
	if (text.length > maximum) throw cueError('CUE data exceeds the configured input limit.', 'INPUT_LIMIT', { limit: maximum });
	if (text.includes('\0')) throw cueError('CUE data contains a NUL character.', 'INVALID_CHARACTER');
	return text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
}

function cueFileName(value: string, line: number): string {
	const match = value.match(/^("[^"]+"|'[^']+'|\S+)\s+\S+$/u)
		?? value.match(/^(?!["'])([^"]+\.[a-z0-9]+)\s+[a-z][a-z0-9_-]*$/iu);
	if (!match) throw cueError('A CUE FILE directive is malformed.', 'INVALID_FILE', { line });
	return cueText(match[1]!, line, 'FILE');
}

function cueText(value: string, line: number, directive: string): string {
	const trimmed = value.trim();
	const quote = trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'") ? "'" : '"';
	const quoted = trimmed.startsWith(quote) && trimmed.endsWith(quote) && trimmed.length >= 2;
	const text = quoted
		? trimmed.slice(1, -1)
		: trimmed;
	const emptyMetadata = quoted && (directive === 'TITLE' || directive === 'PERFORMER');
	if ((!text && !emptyMetadata) || (trimmed.startsWith(quote) && !quoted)
		|| (!quoted && trimmed.endsWith('"'))) {
		throw cueError(`A CUE ${directive} directive is malformed.`, `INVALID_${directive}`, { line });
	}
	return text;
}

function parseCdFrame(value: string, line: number): number {
	const match = value.match(/^(\d+):([0-5]\d):([0-7]\d)$/u);
	if (!match || Number(match[3]) >= CUE_CD_FRAMES_PER_SECOND) {
		throw cueError('A CUE timestamp must use MM:SS:FF with 75 frames per second.', 'INVALID_TIMESTAMP', {
			line,
			value,
		});
	}
	const frames = (Number(match[1]) * 60 + Number(match[2])) * CUE_CD_FRAMES_PER_SECOND + Number(match[3]);
	if (!Number.isSafeInteger(frames)) throw cueError('A CUE timestamp is too large.', 'INVALID_TIMESTAMP', { line, value });
	return frames;
}

function positiveSafeInteger(value: unknown, name: string): number {
	if (!isSafeIntegerInRange(value, 1)) throw new RangeError(`${name} must be a positive safe integer.`);
	return Number(value);
}

function cueError(
	message: string,
	code: string,
	details: Readonly<Record<string, unknown>> = {},
	cause?: unknown,
): AudioEditorCueImportError {
	const error = new AudioEditorCueImportError(message, code, details);
	if (cause !== undefined) Object.defineProperty(error, 'cause', { value: cause });
	return error;
}
