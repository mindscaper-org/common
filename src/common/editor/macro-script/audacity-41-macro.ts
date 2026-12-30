/* SPDX-License-Identifier: AGPL-3.0-only */

import { nativeEffectId } from '../aup4-effect-profiles.js';
import { AUDACITY_EFFECT_MACRO_COMMANDS, audacityMacroEffectProfile } from '../audacity-macro-commands.js';
import { normalizeCommandParameterName } from '../audacity-command-parameters.js';
import { audacityMacroFileLimitError } from '../audacity-macro-parser-failure.ts';
import { parseMacroParameters } from '../audacity-macro-parameter-parser.ts';
import { AUDACITY_41_NATIVE_STEP, audacity41NativeStepName, readAudacity41NativeStep, type Audacity41NativeStep } from '../audacity-41-macro-step.ts';
import { audacity41SelectCommand, AUDACITY_41_SELECT_HANDLER } from '../audacity-41-select-step.ts';
import { audacity41ExportSettings, isAudacity41ExportStep } from '../audacity-41-export-step.ts';
import { audacity41GeneratorStep } from '../audacity-41-generator-step.ts';
import { audacity41EditorAction } from '../audacity-41-editor-actions.ts';
import { audacity41NyquistStep } from '../audacity-41-nyquist-step.ts';
import { audacity41StepForCommand, createMacroCommandStep, isMacroCommandStep } from '../macro-command-steps.ts';
import { normalizeEffectMacroStep } from '../effect-macro-steps.ts';
import { createStableId } from '../project.js';
import { createAudacityMacroPresetStep, formatMacroLine, parseAudacityEffectMacro, serializeAudacityEffectMacro } from '../effect-macros.js';
import { isNonArrayObject } from '../../foundation/non-array-object.ts';
import { isFiniteNumber, isNonBlankString, isNonEmptyString } from '../../foundation/scalar-admission.ts';

type DataRecord = Readonly<Record<string, unknown>>;
type Scalar = string | number | boolean;
type ParametersByName = Readonly<Record<string, Scalar>>;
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
const NATIVE_EFFECT_SYMBOLS: Readonly<Record<string, string>> = {
	'audacity-change-pitch': 'Change pitch', 'audacity-sliding-stretch': 'Sliding stretch', 'audacity-truncate-silence': 'Truncate silence',
};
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
		['PasteOverlap', 'paste-overlap'], ['PasteInsert', 'paste-insert'], ['PasteAllTracksRipple', 'paste-insert-all-tracks-ripple'],
		['CutPerClipRipple', 'cut-per-clip-ripple'], ['CutPerTrackRipple', 'cut-per-track-ripple'], ['CutAllTracksRipple', 'cut-all-tracks-ripple'],
		['DeletePerClipRipple', 'delete-per-clip-ripple'], ['DeletePerTrackRipple', 'delete-per-track-ripple'], ['DeleteAllTracksRipple', 'delete-all-tracks-ripple'],
		['GroupItems', 'group-items'], ['UngroupItems', 'ungroup-items'], ['AddLabel', 'label-add'], ['RemoveTracks', 'track-delete'],
		['SelectLeftOfPlayback', 'select-left-of-playback-position'], ['SelectRightOfPlayback', 'select-right-of-playback-position'],
		['DuplicateTrack', 'track-duplicate'], ['MoveTrackUp', 'track-move-up'], ['MoveTrackDown', 'track-move-down'],
		['MoveTrackTop', 'track-move-top'], ['MoveTrackBottom', 'track-move-bottom'], ['SwapTrackChannels', 'track-swap-channels'],
		['SplitStereo', 'track-split-stereo-to-lr'], ['SplitStereoToMono', 'track-split-stereo-to-center'], ['MakeStereoTrack', 'track-make-stereo'],
	] as const).map(([legacy, native]) => ({ legacy, native: `command://trackedit/${native}`, parameters: {} })),
	{ legacy: 'RepeatLastEffect', native: 'command://effects/repeat-last-effect', parameters: {} },
	{ legacy: 'MixAndRender', native: 'command://trackedit/mix-and-render', parameters: { toNewTrack: 'ToNewTrack' }, defaults: { toNewTrack: false } },
	...effectCodecs(),
];
const BY_NATIVE = new Map(CODECS.map(codec => [codec.native.toLowerCase(), codec]));
const BY_LEGACY = new Map(CODECS.map(codec => [codec.legacy, codec]));

function effectCodecs(): Codec[] {
	return Object.entries(AUDACITY_EFFECT_MACRO_COMMANDS).flatMap(([type, legacy]) => {
		const symbol: unknown = NATIVE_EFFECT_SYMBOLS[type] ?? audacityMacroEffectProfile(type)?.symbol;
		return typeof symbol === 'string' && typeof legacy === 'string' && type !== 'audacity-noise-reduction'
			? [{ legacy, native: `command://effects/apply/${encodeURIComponent(String(nativeEffectId(symbol)))}` }] : [];
	});
}

export function parseAudacity41Macro(text: string, options: { idFactory?: (prefix: string, index?: number) => string } = {}) {
	admitText(text);
	const root = record(JSON.parse(text.replace(/^\uFEFF/u, '')) as unknown, 'Audacity macro');
	if (record(root.metadata, 'Audacity macro metadata').fileVersion !== FILE_VERSION) {
		throw new RangeError('Unsupported Audacity macro file version.');
	}
	const name = macroName(root.name);
	if (!Array.isArray(root.steps) || root.steps.length > MAX_STEPS) throw new RangeError('Invalid Audacity macro step count.');
	const unavailableCommands = new Set<string>();
	const drafts = root.steps.map((raw, index) => {
		const step = readAudacity41NativeStep(raw);
		const codec = 'command' in step ? BY_NATIVE.get(step.command.toLowerCase()) : undefined;
		if (codec && 'command' in step) {
			const underscored = Object.hasOwn(step.params, 'Use_Preset');
			const spaced = Object.hasOwn(step.params, 'Use Preset');
			if (!underscored && !spaced) {
				const fields = nativeFields(codec, step.params, index);
				return parseAudacityEffectMacro(formatMacroLine(codec.legacy, fields), { idFactory: () => 'native-validation' }).effects[0];
			}
			if (!underscored || !spaced || step.params.Use_Preset === step.params['Use Preset']) {
				const resolved = createAudacityMacroPresetStep(codec.legacy, underscored ? step.params.Use_Preset : step.params['Use Preset']);
				if (resolved) return resolved;
			}
		}
		if ('custom' in step && step.custom === AUDACITY_41_SELECT_HANDLER) audacity41SelectCommand(step.data, 1);
		else if (isAudacity41ExportStep(step)) audacity41ExportSettings(step, {});
		else if (!('macro' in step) && !audacity41GeneratorStep(step) && !audacity41EditorAction(step) && !audacity41NyquistStep(step)) {
			unavailableCommands.add(audacity41NativeStepName(step));
		}
		return createMacroCommandStep(AUDACITY_41_NATIVE_STEP, { id: 'native-validation', params: { step } });
	});
	const effects = drafts.map((draft, index) => {
		const id = options.idFactory?.('effect', index) ?? String(createStableId('effect'));
		if (!isNonEmptyString(id) || id.length > 1024) throw new RangeError('Every macro step needs a bounded stable string ID.');
		return isMacroCommandStep(draft) ? createMacroCommandStep(draft.command, { ...draft, id }) : normalizeEffectMacroStep({ ...draft, id });
	});
	if (new Set(effects.map(step => step.id)).size !== effects.length) throw new RangeError('The macro has duplicate step IDs.');
	return Object.freeze({ name, effects: Object.freeze(effects), unavailableCommands: Object.freeze([...unavailableCommands]) });
}

export function serializeAudacity41Macro(name: string, effects: readonly unknown[]): string {
	if (!Array.isArray(effects) || effects.length > MAX_STEPS) throw new RangeError('Invalid Audacity macro step count.');
	const steps = effects.filter(effect => effect?.enabled !== false).map((effect, index): Audacity41NativeStep => {
		const native = isMacroCommandStep(effect) ? audacity41StepForCommand(effect) : null;
		if (native) return readAudacity41NativeStep(native);
		const line = String(serializeAudacityEffectMacro([effect])).trimEnd();
		const divider = line.indexOf(':');
		const fields = parseMacroParameters(line.slice(divider + 1), index + 1);
		const id = selectionExportCommand(line.slice(0, divider), fields);
		const codec = BY_LEGACY.get(id);
		if (!codec) throw new RangeError(`Audacity 4.1 cannot retain the ${id} step.`);
		return { command: codec.native, params: exportFields(codec, fields) };
	});
	const result = `${JSON.stringify({ metadata: { fileVersion: FILE_VERSION }, name: macroName(name), steps }, null, 2)}\n`;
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
			throw new RangeError(`Invalid parameter in Audacity macro step ${index + 1}.`);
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
		const encoded = typeof codec.defaults?.[key] === 'number' ? Number(value)
			: typeof codec.defaults?.[key] === 'boolean' ? value === '1' || value === 'true' : value;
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

function isScalar(value: unknown): value is Scalar {
	return typeof value === 'string' || typeof value === 'boolean' || (isFiniteNumber(value));
}

function record(value: unknown, name: string): DataRecord {
	if (!isNonArrayObject(value)) throw new TypeError(`${name} must be an object.`);
	return value as DataRecord;
}

function macroName(value: unknown): string {
	if (!isNonBlankString(value) || value.length > MAX_NAME || /[\p{Cc}]/u.test(value)) {
		throw new TypeError('An Audacity macro must have a valid name.');
	}
	return value.trim();
}

function admitText(text: string): void {
	if (text.length > MAX_FILE_BYTES || new TextEncoder().encode(text).byteLength > MAX_FILE_BYTES) {
		throw audacityMacroFileLimitError();
	}
}
