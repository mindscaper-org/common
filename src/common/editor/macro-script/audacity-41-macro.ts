/* SPDX-License-Identifier: AGPL-3.0-only */

import { nativeEffectId } from '../aup4-effect-profiles.js';
import { normalizeCommandParameterName } from '../audacity-command-parameters.js';
import { audacityMacroFileLimitError } from '../audacity-macro-parser-failure.ts';
import { parseMacroParameters } from '../audacity-macro-parameter-parser.ts';
import { formatMacroLine, parseAudacityEffectMacro, serializeAudacityEffectMacro } from '../effect-macros.js';

type DataRecord = Readonly<Record<string, unknown>>;
type Scalar = string | number | boolean;
type ParametersByName = Readonly<Record<string, Scalar>>;
type Step = Readonly<{ command: string; params: ParametersByName }>;
interface Codec {
	readonly legacy: string;
	readonly native: string;
	readonly parameters?: Readonly<Record<string, string>>;
	readonly defaults?: ParametersByName;
}

const FILE_VERSION = '1.0';
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_STEPS = 256;
const MAX_PARAMETERS = 512;
const MAX_NAME = 256;

// Command URIs, parameter names and defaults from Audacity
// eb840da1f2a5413029d75543919342d6e3a4e826, trackeditcommands.h and effectscommands.h.
const TIME_PARAMETERS = { start: 'Start', end: 'End', relativeTo: 'RelativeTo' };
const TRACK_PARAMETERS = { trackIndex: 'Track', trackCount: 'TrackCount', mode: 'Mode' };
const TIME_DEFAULTS = { start: 0, end: 0, relativeTo: 'ProjectStart' };
const TRACK_DEFAULTS = { trackIndex: 0, trackCount: 1, mode: 'Set' };
const CODECS: readonly Codec[] = [
	{ legacy: 'SelectTime', native: 'command://trackedit/select-time', parameters: TIME_PARAMETERS, defaults: TIME_DEFAULTS },
	{ legacy: 'SelectTracks', native: 'command://trackedit/select-tracks', parameters: TRACK_PARAMETERS, defaults: TRACK_DEFAULTS },
	{ legacy: 'Select', native: 'command://trackedit/select', parameters: { ...TIME_PARAMETERS, ...TRACK_PARAMETERS },
		defaults: { ...TIME_DEFAULTS, ...TRACK_DEFAULTS } },
	...([
		['SelectAll', 'select-all'], ['SelAllTracks', 'select-all-tracks'], ['SelectNone', 'clear-selection'],
		['SelTrackStartToCursor', 'select-track-start-to-cursor'], ['SelTrackStartToEnd', 'select-track-start-to-end'],
		['SelCursorToTrackEnd', 'select-cursor-to-track-end'], ['SelPrevClip', 'select-previous-clip'],
		['SelNextClip', 'select-next-clip'], ['ZeroCross', 'zero-cross'], ['Cut', 'cut'], ['Copy', 'copy'],
		['Paste', 'paste-default'], ['Delete', 'delete'], ['Duplicate', 'duplicate'], ['Split', 'split'],
		['SplitNew', 'split-into-new-track'], ['Join', 'join'], ['Disjoin', 'disjoin'], ['Trim', 'trim-audio-outside-selection'],
		['Silence', 'silence-audio-selection'], ['SplitCut', 'cut-leave-gap'], ['SplitDelete', 'delete-leave-gap'],
		['NewMonoTrack', 'new-mono-track'], ['NewStereoTrack', 'new-stereo-track'], ['NewLabelTrack', 'new-label-track'],
	] as const).map(([legacy, native]) => ({ legacy, native: `command://trackedit/${native}`, parameters: {} })),
	...([
		['Amplify', 'Amplify'], ['Distortion', 'Distortion'], ['Echo', 'Echo'], ['FadeIn', 'Fade In'],
		['FadeOut', 'Fade Out'], ['Invert', 'Invert'], ['Normalize', 'Normalize'], ['Phaser', 'Phaser'],
		['Reverb', 'Reverb'], ['Reverse', 'Reverse'], ['Wahwah', 'Wahwah'],
	] as const).map(([legacy, symbol]) => ({
		legacy, native: `command://effects/apply/${encodeURIComponent(String(nativeEffectId(symbol)))}`,
	})),
];
const BY_NATIVE = new Map(CODECS.map(codec => [codec.native, codec]));
const BY_LEGACY = new Map(CODECS.map(codec => [codec.legacy, codec]));

export function parseAudacity41Macro(text: string, options: { idFactory?: (prefix: string, index?: number) => string } = {}) {
	admitText(text);
	const root = record(JSON.parse(text.replace(/^\uFEFF/u, '')) as unknown, 'Audacity macro');
	if (record(root.metadata, 'Audacity macro metadata').fileVersion !== FILE_VERSION) {
		throw new RangeError('Unsupported Audacity macro file version.');
	}
	const name = macroName(root.name);
	if (!Array.isArray(root.steps) || root.steps.length > MAX_STEPS) throw new RangeError('Invalid Audacity macro step count.');
	const lines: string[] = [];
	const ignoredCommands = new Set<string>();
	for (const [index, raw] of root.steps.entries()) {
		const step = record(raw, 'Audacity macro step');
		const id = stepId(step);
		const codec = typeof step.command === 'string' ? BY_NATIVE.get(id) : undefined;
		if (!codec) { ignoredCommands.add(id); continue; }
		const fields = nativeFields(codec, record(step.params ?? {}, 'Audacity macro parameters'), index);
		lines.push(String(formatMacroLine(codec.legacy, fields)));
	}
	const effects = lines.length ? parseAudacityEffectMacro(lines.join('\n'), options).effects : Object.freeze([]);
	return Object.freeze({ name, effects, ignoredCommands: Object.freeze([...ignoredCommands]) });
}

export function serializeAudacity41Macro(name: string, effects: readonly unknown[]): string {
	const oldSyntax = String(serializeAudacityEffectMacro(effects));
	const steps = oldSyntax.trimEnd().split('\n').map((line, index): Step => {
		const divider = line.indexOf(':');
		const fields = parseMacroParameters(line.slice(divider + 1), index + 1);
		const id = selectionExportCommand(line.slice(0, divider), fields);
		const codec = BY_LEGACY.get(id);
		if (!codec) throw new RangeError(`Audacity 4.1 cannot retain the ${id} step.`);
		return { command: codec.native, params: exportFields(codec, fields) };
	});
	const result = JSON.stringify({ metadata: { fileVersion: FILE_VERSION }, name: macroName(name), steps }, null, 2) + '\n';
	admitText(result);
	return result;
}

function selectionExportCommand(id: string, fields: ReadonlyMap<string, string>): string {
	if (id !== 'Select' || !fields.size) return id;
	if ([...fields.keys()].every(key => Object.values(TIME_PARAMETERS).includes(key))) return 'SelectTime';
	if ([...fields.keys()].every(key => Object.values(TRACK_PARAMETERS).includes(key))) return 'SelectTracks';
	return id;
}

function nativeFields(codec: Codec, values: DataRecord, index: number): [string, Scalar][] {
	const entries = Object.entries(values);
	if (entries.length > MAX_PARAMETERS) throw new RangeError('An Audacity macro step has too many parameters.');
	const supplied = new Map<string, Scalar>();
	for (const [key, value] of entries) {
		const name = codec.parameters ? (Object.hasOwn(codec.parameters, key) ? codec.parameters[key] : undefined)
			: String(normalizeCommandParameterName(key));
		if (!name || !/^[A-Za-z_][A-Za-z0-9_.-]*$/u.test(name) || supplied.has(name) || !isScalar(value)
			|| (codec.defaults && typeof value !== typeof codec.defaults[key])
			|| ((key === 'trackIndex' || key === 'trackCount') && !Number.isSafeInteger(value))) {
			throw new RangeError(`Invalid parameter in Audacity macro step ${String(index + 1)}.`);
		}
		supplied.set(name, value);
	}
	for (const [key, value] of Object.entries(codec.defaults ?? {})) {
		const name = codec.parameters?.[key];
		if (name && !supplied.has(name)) supplied.set(name, value);
	}
	return [...supplied];
}

function exportFields(codec: Codec, fields: ReadonlyMap<string, string>): ParametersByName {
	if (!codec.parameters) return Object.fromEntries(fields);
	const entries: [string, Scalar][] = [];
	const wireNames = new Map(Object.entries(codec.parameters).map(([key, name]) => [name, key]));
	for (const [name, value] of fields) {
		const key = wireNames.get(name);
		if (!key) throw new RangeError(`Audacity 4.1 cannot retain the ${name} parameter.`);
		const encoded = typeof codec.defaults?.[key] === 'number' ? Number(value) : value;
		if ((key === 'trackIndex' || key === 'trackCount') && !Number.isSafeInteger(encoded)) {
			throw new RangeError('Audacity 4.1 track indices and counts must be integers.');
		}
		entries.push([key, encoded]);
	}
	for (const [key, value] of Object.entries(codec.defaults ?? {})) {
		if (typeof value === 'number' && !fields.has(codec.parameters[key]!)) {
			throw new RangeError(`Set ${key} before exporting this selection to Audacity 4.1.`);
		}
	}
	return Object.fromEntries(entries);
}

function stepId(step: DataRecord): string {
	const names = ['command', 'macro', 'custom'].filter(key => Object.hasOwn(step, key));
	const value = names.length === 1 ? step[names[0]!] : undefined;
	if (typeof value !== 'string' || !value.trim() || value.length > 1024 || /[\p{Cc}]/u.test(value)) {
		throw new TypeError('An Audacity macro step must have one command, macro reference, or custom identifier.');
	}
	return value;
}

function isScalar(value: unknown): value is Scalar {
	return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

function record(value: unknown, name: string): DataRecord {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${name} must be an object.`);
	return value as DataRecord;
}

function macroName(value: unknown): string {
	if (typeof value !== 'string' || !value.trim() || value.length > MAX_NAME || /[\p{Cc}]/u.test(value)) {
		throw new TypeError('An Audacity macro must have a valid name.');
	}
	return value.trim();
}

function admitText(text: string): void {
	if (text.length > MAX_FILE_BYTES || new TextEncoder().encode(text).byteLength > MAX_FILE_BYTES) {
		throw audacityMacroFileLimitError();
	}
}
