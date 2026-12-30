/*
 * SPDX-License-Identifier: GPL-3.0-only
 *
 * Running Audacity's selection commands. The arithmetic — which edge each
 * `RelativeTo` measures from, what an absent parameter leaves alone, and how a
 * track range is set, added or removed — is ported from Audacity 3.7.7 commit
 * 5ef610ed23260d6d648175735bb16b32536eb30b, src/commands/SelectCommand.cpp.
 * Audacity is distributed under GPL version 3; this TypeScript adaptation was
 * created for kw.media in 2026.
 */

import { audacityMacroMenuCommand } from '../../../../audacity-macro-menu-commands.ts';
import { audacity41StepForCommand, type MacroCommandStep } from '../../../../macro-command-steps.ts';
import { audacity41SelectCommand, AUDACITY_41_SELECT_HANDLER } from '../../../../audacity-41-select-step.ts';
import { audacity41ExportIsStereo, audacity41ExportSettings, isAudacity41ExportStep } from '../../../../audacity-41-export-step.ts';
import { audacity41GeneratorStep } from '../../../../audacity-41-generator-step.ts';
import type { audacity41NyquistStep } from '../../../../audacity-41-nyquist-step.ts';
import type { Audacity41EditorAction } from '../../../../audacity-41-editor-actions.ts';
import type { Audacity41NativeStep } from '../../../../audacity-41-macro-step.ts';
import { resolveSelectionRange } from '../../../../selection-range.ts';
import { prepareSelectedTrackRemoval } from '../../../../selected-track-removal.ts';
import type { AudioEditorCommand } from '../../../../commands/protocol.ts';
import { createMacroProjectFileService } from './macro-project-file.ts';
import { isFiniteNumber } from '../../../../../foundation/scalar-admission.ts';

export interface MacroCommandTrack extends Readonly<Record<string, unknown>> {
	readonly id: string;
}

export interface MacroCommandSelection {
	readonly startFrame: number;
	readonly endFrame: number;
	readonly trackIds?: readonly string[];
	readonly clipIds?: readonly string[];
	readonly frequencyRange?: Readonly<{ minimumFrequency: number; maximumFrequency: number }> | null;
}

export interface MacroCommandProject extends Readonly<Record<string, unknown>> {
	readonly id?: string;
	readonly tracks: readonly MacroCommandTrack[];
	readonly selection?: MacroCommandSelection | null;
}

export interface MacroCommandServiceRuntime {
	readonly getProject: () => MacroCommandProject;
	readonly getSelectedTrackId?: () => string | null;
	readonly projectSampleRate: () => number;
	/**
	 * The last frame the project's own content reaches, which `ProjectEnd`
	 * measures back from. Not the timeline's visible extent, which runs past the
	 * content so there is somewhere to drag to.
	 */
	readonly timelineDurationFrames: () => number;
	readonly setExactSelection: (
		startFrame: number,
		endFrame: number,
		details?: Readonly<Record<string, unknown>>,
		options?: Readonly<{ nativeTime?: boolean }>,
	) => unknown;
	/**
	 * The editor's own action tree, read at call time.
	 *
	 * Bare commands name a path into it rather than into the action manifest,
	 * because the manifest also describes a tier that only asks the interface to
	 * open something — a command that cannot run headlessly has nowhere to be
	 * written down this way.
	 */
	readonly getActions?: () => Readonly<Record<string, unknown>> | null;
	readonly fileService?: Parameters<typeof createMacroProjectFileService>[0]['files'];
}

const TRACK_MODES = Object.freeze({ set: 'set', add: 'add', remove: 'remove' } as const);
const EDIT_ACTIONS: Readonly<Record<string, string>> = Object.freeze({
	Cut: 'cut', Copy: 'copy', Paste: 'paste', Delete: 'delete', Duplicate: 'duplicate',
	Split: 'split', SplitNew: 'split-new-track', Join: 'join', Trim: 'trim-outside-selection',
	SplitCut: 'cut-leave-gap', SplitDelete: 'delete-leave-gap',
	PasteOverlap: 'paste-overlap', PasteInsert: 'paste-insert', PasteAllTracksRipple: 'paste-all-tracks-ripple',
	CutPerClipRipple: 'cut-per-clip-ripple', CutPerTrackRipple: 'cut-per-track-ripple', CutAllTracksRipple: 'cut-all-tracks-ripple',
	DeletePerClipRipple: 'delete-per-clip-ripple', DeletePerTrackRipple: 'delete-per-track-ripple', DeleteAllTracksRipple: 'delete-all-tracks-ripple',
	GroupItems: 'group', UngroupItems: 'ungroup',
});
const TRACK_COMMANDS = new Set(['DuplicateTrack', 'MoveTrackUp', 'MoveTrackDown', 'MoveTrackTop', 'MoveTrackBottom',
	'SwapTrackChannels', 'SplitStereo', 'SplitStereoToMono']);
const REVERSE_TRACK_ORDER = new Set(['MoveTrackDown', 'MoveTrackTop']);

/** Whether this build can run the command a step names. */
export function isRunnableMacroCommand(command: string): boolean {
	const menuCommand = audacityMacroMenuCommand(command);
	return command === 'Select' || command === 'SelectTime'
		|| command === 'SelectFrequencies' || command === 'SelectTracks'
		|| (menuCommand !== null && menuCommand.runnable !== false);
}

export function createMacroCommandService(runtime: MacroCommandServiceRuntime) {
	let cancelNative: (() => unknown) | null = null;
	const projectFiles = createMacroProjectFileService({
		files: runtime.fileService, getProject: runtime.getProject,
		action: path => resolveAction(runtime.getActions?.(), path),
	});
	return Object.freeze({ runMacroCommand, validateNativeStep, cancelNativeStep: () => cancelNative?.() });

	function runMacroCommand(step: MacroCommandStep): unknown {
		const native = audacity41StepForCommand(step);
		if (native && 'custom' in native && native.custom === AUDACITY_41_SELECT_HANDLER) {
			return runSelection(audacity41SelectCommand(native.data, runtime.getProject().tracks.length), true);
		}
		if (native && isAudacity41ExportStep(native)) return exportAudio(native);
		const generator = native && audacity41GeneratorStep(native);
		if (generator) return generateAudio(generator);
		if (native && isNyquistCommand(native)) return runNyquist(native);
		if (native) return import('../../../../audacity-41-editor-actions.ts').then(({ audacity41EditorAction }) => {
			const action = audacity41EditorAction(native);
			if (!action) throw new RangeError(`This build cannot run the macro command ${step.command}.`);
			return runNativeAction(action);
		});
		if (!isRunnableMacroCommand(step.command)) {
			throw new RangeError(`This build cannot run the macro command ${step.command}.`);
		}
		const menuCommand = audacityMacroMenuCommand(step.command);
		if (menuCommand) {
			return runMenuCommand(step, menuCommand.path);
		}
		return runSelection(step);
	}

	function validateNativeStep(step: Audacity41NativeStep): boolean | Promise<boolean> {
		if ('custom' in step && step.custom === AUDACITY_41_SELECT_HANDLER) {
			audacity41SelectCommand(step.data, runtime.getProject().tracks.length);
			return true;
		}
		if (audacity41GeneratorStep(step)) return typeof generatorAction() === 'function';
		if (isNyquistCommand(step)) return resolveAction(runtime.getActions?.(), 'nyquist.evaluate') !== null
			&& import('../../../../audacity-41-nyquist-step.ts').then(module => module.audacity41NyquistStep(step) !== null);
		if (isAudacity41ExportStep(step)) {
			audacity41ExportSettings(step, {});
			return Boolean(exportActions()?.start);
		}
		if (!('command' in step)) return false;
		return import('../../../../audacity-41-editor-actions.ts').then(({ audacity41EditorAction }) => {
			const action = audacity41EditorAction(step);
			if (action?.kind === 'project-file') return projectFiles.available(action);
			return Boolean(action && (action.kind === 'select-time' || resolveAction(runtime.getActions?.(), actionPath(action))));
		});
	}

	async function runNativeAction(action: Audacity41EditorAction): Promise<unknown> {
		if (action.kind === 'select-time') return runSelection({ command: 'SelectTime', params: { start: action.start, end: action.end } }, true);
		if (action.kind === 'project-file') {
			const cancellation = new AbortController();
			cancelNative = () => cancellation.abort();
			try { return await projectFiles.run(action, cancellation.signal); }
			finally { cancelNative = null; }
		}
		const path = actionPath(action);
		const invoke = resolveAction(runtime.getActions?.(), path);
		if (!invoke) throw new RangeError(`The Audacity command requires ${path}.`);
		if (action.kind === 'select-track') {
			const track = runtime.getProject().tracks[action.index];
			if (!track) throw new RangeError(`Track index ${action.index} is outside this project.`);
			return invoke(track.id);
		}
		if (action.kind === 'edit-tracks') {
			const project = runtime.getProject();
			const picked = runtime.getSelectedTrackId?.();
			const selected = new Set(project.selection?.trackIds?.length ? project.selection.trackIds : picked ? [picked] : []);
			const tracks = project.tracks.filter(track => selected.has(track.id) && (!action.audioOnly || track.type === 'audio'));
			if (!tracks.length) throw new RangeError('Select tracks before running this Audacity command.');
			return invoke({ type: 'batch', commands: tracks.map(track => ({ type: 'track/update', trackId: track.id, changes: action.changes })) });
		}
		if (action.kind === 'seek') return invoke(Math.round(action.seconds * runtime.projectSampleRate()));
		if (action.cancellable) {
			const cancellation = new AbortController();
			cancelNative = () => cancellation.abort();
			try { return await invoke(...action.args, cancellation.signal); }
			finally { cancelNative = null; }
		}
		const result = await invoke(...action.args);
		if ((path === 'project.saveFile' && result === false)
			|| (result && typeof result === 'object' && (Reflect.get(result, 'cancelled') || Reflect.get(result, 'closed') === false))) {
			throw new DOMException('The Audacity macro command was cancelled.', 'AbortError');
		}
		return result;
	}

	async function exportAudio(step: Audacity41NativeStep): Promise<void> {
		const actions = exportActions();
		if (!actions?.start) throw new RangeError('Audacity audio export is unavailable.');
		const project = runtime.getProject();
		const settings = audacity41ExportSettings(step, { title: project.title, sampleRate: runtime.projectSampleRate(), stereo: audacity41ExportIsStereo(project) });
		cancelNative = actions.cancel ?? null;
		try {
			const result = await actions.start(settings);
			if (result && typeof result === 'object' && 'cancelled' in result && result.cancelled) {
				throw new DOMException('The macro audio export was cancelled.', 'AbortError');
			}
			if (!result) throw new Error('The macro audio export did not create a file.');
		} finally {
			cancelNative = null;
		}
	}

	async function runNyquist(step: Parameters<typeof audacity41NyquistStep>[0]): Promise<void> {
		const actions = runtime.getActions?.();
		const evaluate = resolveAction(actions, 'nyquist.evaluate');
		if (!evaluate) throw new RangeError('Nyquist is unavailable.');
		const cancel = resolveAction(actions, 'nyquist.cancel');
		const controller = new AbortController();
		const project = runtime.getProject().id;
		cancelNative = () => { controller.abort(); return cancel?.(); };
		try {
			const module = await import('../../../../audacity-41-nyquist-step.ts');
			controller.signal.throwIfAborted();
			const plugin = module.audacity41NyquistStep(step);
			if (!plugin) throw new RangeError('The Audacity Nyquist plug-in or its settings are unavailable.');
			const source = await plugin.load(controller.signal);
			controller.signal.throwIfAborted();
			if (runtime.getProject().id !== project) throw new DOMException('The project changed before the Nyquist step could run.', 'AbortError');
			const { name, role, type, restoreSplits } = plugin.metadata;
			const result = await evaluate({ source, name, role, language: 'lisp', pluginType: type,
				restoreSplits: restoreSplits !== '0', controls: plugin.controls });
			controller.signal.throwIfAborted();
			if (!result) throw new Error(`The Nyquist step “${name}” did not produce a result.`);
		} finally {
			cancelNative = null;
		}
	}

	function exportActions() {
		return runtime.getActions?.()?.export as Readonly<{
			start?: (settings: ReturnType<typeof audacity41ExportSettings>) => unknown;
			cancel?: () => unknown;
		}> | undefined;
	}

	async function generateAudio(generator: NonNullable<ReturnType<typeof audacity41GeneratorStep>>): Promise<void> {
		const generate = generatorAction();
		if (!generate) throw new RangeError('Audacity audio generation is unavailable.');
		const abort = new AbortController();
		cancelNative = () => abort.abort();
		try {
			const clip = await generate(generator.type, { ...generator.options, signal: abort.signal });
			abort.signal.throwIfAborted();
			if (typeof clip !== 'string') throw new Error('The macro generator produced no audio.');
		} finally {
			cancelNative = null;
		}
	}

	function generatorAction() {
		const group = runtime.getActions?.()?.generators as Readonly<{ generate?: (type: string, options: Readonly<Record<string, unknown>>) => unknown }> | undefined;
		return group?.generate;
	}

	function runSelection(step: Pick<MacroCommandStep, 'command' | 'params'>, native = false) {
		const project = runtime.getProject();
		const params = step.params;
		const wantsTime = step.command === 'Select' || step.command === 'SelectTime';
		const wantsFrequencies = step.command === 'Select' || step.command === 'SelectFrequencies';
		const wantsTracks = step.command === 'Select' || step.command === 'SelectTracks';
		const changesTime = wantsTime && (has(params, 'start') || has(params, 'end'));
		const changesTracks = wantsTracks && (has(params, 'track') || has(params, 'trackCount') || has(params, 'mode'));
		const effectiveRange = changesTime || changesTracks ? resolveSelectionRange(project) : null;
		const selection = effectiveRange ? { ...project.selection, ...effectiveRange }
			: project.selection ?? { startFrame: 0, endFrame: 0 };

		// Audacity leaves the selection alone entirely when a time command carries
		// neither edge, so an unrelated Select that only names tracks does not
		// silently collapse the range to zero.
		const requestedRange = changesTime
			? timeRange(params, selection)
			: { startFrame: selection.startFrame, endFrame: selection.endFrame };
		const range = {
			startFrame: changesTime && has(params, 'start') ? requestedRange.startFrame : selection.startFrame,
			endFrame: changesTime && has(params, 'end') ? requestedRange.endFrame : selection.endFrame,
		};

		// The track selection is carried through every command, because upstream a
		// time or frequency command does not touch it — and a selection written
		// without it would drop whatever the reader or an earlier step selected.
		const details: Record<string, unknown> = {
			trackIds: changesTracks
				? trackIds(params, project, selection)
				: [...(selection.trackIds ?? [])],
		};
		if (!changesTime && !changesTracks && selection.clipIds?.length) {
			details.clipIds = [...selection.clipIds];
		}
		if (selection.frequencyRange) details.frequencyRange = selection.frequencyRange;
		if (wantsFrequencies && (has(params, 'high') || has(params, 'low'))) {
			details.frequencyRange = frequencyRange(params, selection);
		}
		const start = native ? Math.max(0, Math.min(range.startFrame, range.endFrame)) : range.startFrame;
		const end = native ? Math.max(0, Math.max(range.startFrame, range.endFrame)) : range.endFrame;
		runtime.setExactSelection(start, end, details, { nativeTime: true });
		// Native No tracks also retires the focused-track edit fallback. A macro
		// that explicitly removes every track must publish the same empty scope.
		if (changesTracks && Array.isArray(details.trackIds) && details.trackIds.length === 0) {
			const timeline = runtime.getActions?.()?.timeline;
			const action = timeline && typeof timeline === 'object'
				? (timeline as Readonly<Record<string, unknown>>).selectNoTracks : null;
			if (typeof action === 'function') (action as () => unknown)();
		}
	}

	/**
	 * Run one bare command by walking the editor's own action tree.
	 *
	 * A path that does not resolve is a catalogue that has drifted from the
	 * editor, and saying so is better than a step that quietly does nothing —
	 * which is exactly how a macro produces a plausible-looking wrong result.
	 */
	function runMenuCommand(step: MacroCommandStep, path: string): unknown {
		const { command } = step;
		const actions = runtime.getActions?.();
		const target = resolveAction(actions, path);
		if (!target) {
			throw new RangeError(`The macro command ${command} has no editor action (${path}).`);
		}
		if (command === 'NewMonoTrack' || command === 'NewStereoTrack' || command === 'NewLabelTrack') {
			const before = runtime.getProject();
			const selection = before.selection;
			const range = resolveSelectionRange(before) ?? selection ?? { startFrame: 0, endFrame: 0 };
			const created = (target as () => unknown)();
			const after = runtime.getProject();
			if (typeof created !== 'string' || after.id !== before.id || before.tracks.some(track => track.id === created)
				|| !after.tracks.some(track => track.id === created)) {
				throw new RangeError(`The macro command ${command} did not create a track in the current project.`);
			}
			runtime.setExactSelection(range.startFrame, range.endFrame, {
				trackIds: [created], clipIds: [], frequencyRange: selection?.frequencyRange ?? null,
			}, { nativeTime: true });
			return created;
		}
		if (command === 'SelectAll' || command === 'SelAllTracks') {
			const frequencyRange = runtime.getProject().selection?.frequencyRange;
			const result = command === 'SelectAll' ? (target as (options: Readonly<{ nativeRegion: boolean }>) => unknown)({ nativeRegion: true })
				: (target as (options: Readonly<{ nativeTime: boolean }>) => unknown)({ nativeTime: true });
			const selection = runtime.getProject().selection;
			return frequencyRange && selection ? runtime.setExactSelection(selection.startFrame, selection.endFrame,
				{ ...selection, frequencyRange }, { nativeTime: true }) : result;
		}
		if (command === 'SelNextClip' || command === 'SelPrevClip') {
			return (target as (options: Readonly<{ nativeRegion: boolean }>) => unknown)({ nativeRegion: true });
		}
		if (command === 'SortByTime' || command === 'SortByName') {
			return (target as (options: Readonly<{ nativeSort: boolean }>) => unknown)({ nativeSort: true });
		}
		if (command === 'Disjoin') {
			return (target as (options: Readonly<{ nativeSilence: boolean }>) => unknown)({ nativeSilence: true });
		}
		if (command === 'SelectNone') {
			const timeline = actions?.timeline;
			const noTracks = timeline && typeof timeline === 'object'
				? (timeline as Readonly<Record<string, unknown>>).selectNoTracks : null;
			if (typeof noTracks !== 'function') throw new RangeError('SelectNone requires the editor\'s track deselection action.');
			const project = runtime.getProject();
			const frame = resolveSelectionRange(project)?.startFrame ?? project.selection?.startFrame ?? 0;
			runtime.setExactSelection(frame, frame, { trackIds: [], clipIds: [], frequencyRange: project.selection?.frequencyRange ?? null }, { nativeTime: true });
			return (noTracks as () => unknown)();
		}
		const editAction = EDIT_ACTIONS[command];
		const edit = actions?.edit;
		const execute = edit && typeof edit === 'object'
			? (edit as Readonly<Record<string, unknown>>).execute : null;
		if (editAction && typeof execute === 'function') {
			// Interactive edits report their own failures. A macro must receive the
			// failure so its transaction can stop and restore the earlier steps.
			return (execute as (action: string, options: { propagateErrors: boolean }) => unknown)(
				editAction, { propagateErrors: true },
			);
		}
		if (command === 'RemoveTracks') {
			const removal = prepareSelectedTrackRemoval(runtime.getProject(), runtime.getSelectedTrackId?.());
			return removal ? (target as (value: AudioEditorCommand) => unknown)(removal) : null;
		}
		if (TRACK_COMMANDS.has(command)) return runOnSelectedTracks(command, target as (id: string) => unknown);
		if (command === 'MixAndRender' && step.params.toNewTrack === true) {
			return (target as (options: object) => unknown)({ mixDown: true, renderEffects: true, replaceOriginals: false });
		}
		return (target as () => unknown)();
	}

	async function runOnSelectedTracks(command: string, run: (id: string) => unknown): Promise<void> {
		const project = runtime.getProject();
		const selected = new Set(project.selection?.trackIds ?? []);
		const trackIds = project.tracks.filter(track => selected.has(track.id)).map(track => track.id);
		const focused = runtime.getSelectedTrackId?.();
		if (!trackIds.length && focused) trackIds.push(focused);
		if (!trackIds.length) throw new RangeError(`Select at least one track before running ${command}.`);
		if (REVERSE_TRACK_ORDER.has(command)) trackIds.reverse();
		for (const trackId of trackIds) await run(trackId);
	}

	/**
	 * Where each edge lands, in Audacity's own asymmetric terms: `Project`
	 * extends past the project end, `ProjectEnd` counts backwards from it, and
	 * `Selection` moves each edge by its own offset.
	 */
	function timeRange(
		params: Readonly<Record<string, unknown>>,
		selection: MacroCommandSelection,
	): Readonly<{ startFrame: number; endFrame: number }> {
		const sampleRate = runtime.projectSampleRate();
		const toFrames = (seconds: number) => Math.round(seconds * sampleRate);
		const start = toFrames(number(params.start));
		const end = toFrames(number(params.end));
		const projectEnd = runtime.timelineDurationFrames();
		switch (params.relativeTo) {
			case 'project':
				return { startFrame: start, endFrame: projectEnd + end };
			case 'project-end':
				return { startFrame: projectEnd - start, endFrame: projectEnd - end };
			case 'selection-start':
				return { startFrame: selection.startFrame + start, endFrame: selection.startFrame + end };
			case 'selection':
				return { startFrame: selection.startFrame + start, endFrame: selection.endFrame + end };
			case 'selection-end':
				return { startFrame: selection.endFrame - start, endFrame: selection.endFrame - end };
			default:
				return { startFrame: start, endFrame: end };
		}
	}

	function frequencyRange(
		params: Readonly<Record<string, unknown>>,
		selection: MacroCommandSelection,
	): Readonly<{ minimumFrequency: number; maximumFrequency: number }> {
		const current = selection.frequencyRange ?? { minimumFrequency: 0, maximumFrequency: runtime.projectSampleRate() / 2 };
		return {
			minimumFrequency: has(params, 'low') ? number(params.low) : current.minimumFrequency,
			maximumFrequency: has(params, 'high') ? number(params.high) : current.maximumFrequency,
		};
	}

	/**
	 * Which tracks the range covers, applied by position as Audacity applies it.
	 * `Set` replaces the selection, `Add` widens it, and `Remove` takes the range
	 * back out; tracks outside the range are untouched by the latter two.
	 */
	function trackIds(
		params: Readonly<Record<string, unknown>>,
		project: MacroCommandProject,
		selection: MacroCommandSelection,
	): readonly string[] {
		const first = has(params, 'track') ? number(params.track) : 0;
		const count = has(params, 'trackCount') ? number(params.trackCount) : 1;
		const mode = has(params, 'mode') ? String(params.mode) : TRACK_MODES.set;
		const last = first + count;
		const selected = new Set(selection.trackIds ?? []);
		const covered = (index: number) => first <= index && index < last;
		return project.tracks.filter((track, index) => {
			if (mode === TRACK_MODES.set) return covered(index);
			if (!covered(index)) return selected.has(track.id);
			return mode === TRACK_MODES.add;
		}).map(({ id }) => id);
	}
}

function actionPath(action: Exclude<Audacity41EditorAction, { kind: 'select-time' | 'project-file' }>): string {
	if (action.kind === 'action') return action.path;
	if (action.kind === 'select-track') return 'timeline.selectTrack';
	if (action.kind === 'edit-tracks') return 'edit.commit';
	return action.play ? 'transport.seekAndPlay' : 'transport.seek';
}

function resolveAction(actions: Readonly<Record<string, unknown>> | null | undefined, path: string): ((...args: unknown[]) => unknown) | null {
	let target: unknown = actions;
	for (const segment of path.split('.')) {
		if (!target || typeof target !== 'object' || !Object.hasOwn(target, segment)) return null;
		target = (target as Readonly<Record<string, unknown>>)[segment];
	}
	return typeof target === 'function' ? target as (...args: unknown[]) => unknown : null;
}

function isNyquistCommand(step: Audacity41NativeStep): boolean {
	return 'command' in step && step.command.startsWith('command://effects/apply/Effect_Nyquist_');
}

function has(params: Readonly<Record<string, unknown>>, name: string): boolean {
	return Object.hasOwn(params, name);
}

function number(value: unknown): number {
	return isFiniteNumber(value) ? value : 0;
}
