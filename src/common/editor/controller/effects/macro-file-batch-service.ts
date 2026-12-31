/* SPDX-License-Identifier: AGPL-3.0-only */

import type { MacroAudioInputResolver } from '../../macro-audio-input.ts';
import { sanitizeSuggestedFileName } from '../../portable-save-file-name.ts';
import { fitExportFileName } from '../../export-name-byte-budget.ts';
import { audacity41ExportSettings, isAudacity41ExportStep } from '../../audacity-41-export-step.ts';
import type { Audacity41NativeStep } from '../../audacity-41-macro-step.ts';
import { isEffectMacroStepType } from '../../effect-macro-steps.ts';
import { audacity41StepForCommand, isMacroCommandStep, normalizeMacroCommandStep } from '../../macro-command-steps.ts';
import { planAudacityMacroReferences, type SavedMacroReference } from './internal/macro/audacity-macro-references.ts';
import { thrownValueMessage } from '../../../foundation/thrown-value-message.ts';

export type MacroFileBatchDefinition =
	| Readonly<{ kind: 'script'; name: string; source: string }>
	| Readonly<{ kind: 'steps'; name: string; effects: readonly Readonly<Record<string, unknown>>[] }>;
export type MacroFileBatchFormat = 'wav' | 'flac' | 'mp3' | 'ogg-vorbis';
export interface MacroFileBatchRow {
	readonly name: string;
	readonly status: 'completed' | 'failed' | 'cancelled' | 'skipped';
	readonly message?: string;
	readonly cleanupMessage?: string;
}
export interface MacroFileBatchRequest<Input = Readonly<{ name: string }>, Target = unknown> {
	readonly macro: MacroFileBatchDefinition;
	readonly items: readonly Readonly<{ input: Input } & ({ target: Target } | { targets: readonly Target[] })>[];
	readonly format: MacroFileBatchFormat;
	readonly signal: AbortSignal;
	readonly resolveAudioInput?: MacroAudioInputResolver;
	readonly onProgress?: (rows: readonly MacroFileBatchRow[], total: number, current: string | null) => void;
}
export interface MacroFileBatchSession<Target> {
	run(macro: MacroFileBatchDefinition, resolver: MacroAudioInputResolver | undefined, signal: AbortSignal,
		exportNativeStep?: (step: Audacity41NativeStep) => Promise<unknown>): Promise<unknown>;
	export(target: Target, format: MacroFileBatchFormat, signal: AbortSignal, nativeStep?: Audacity41NativeStep): Promise<unknown>;
	dispose(): Promise<unknown>;
}

export function macroFileBatchOutputName(inputName: string, format: MacroFileBatchFormat) {
	const stem = Array.from(sanitizeSuggestedFileName(inputName).replace(/\.[^.]+$/u, '')).slice(0, 120).join('');
	return fitExportFileName(stem, '', `-processed.${format === 'ogg-vorbis' ? 'ogg' : format}`);
}

export function prepareMacroFileBatch(macro: MacroFileBatchDefinition, format: MacroFileBatchFormat,
	listSavedMacros: () => readonly SavedMacroReference<Readonly<Record<string, unknown>>>[] = () => []) {
	const program = macro.kind === 'steps' ? planAudacityMacroReferences(macro.effects, listSavedMacros, isKnownBatchStep) : null;
	const effects = program?.effects ?? [];
	const exports = effects.flatMap(step => {
		const native = isMacroCommandStep(step) ? audacity41StepForCommand(step) : null;
		return native && isAudacity41ExportStep(native) ? [native] : [];
	});
	const formats = exports.map(step => audacity41ExportSettings(step, {}).format);
	return {
		formats,
		outputCount: formats.length || 1,
		macro: macro.kind === 'steps' ? { ...macro, effects } : macro,
		disabledPass: program?.disabledPass === true,
		outputNames(inputName: string): string[] {
			if (!formats.length) return [macroFileBatchOutputName(inputName, format)];
			const title = inputName.replace(/\.[^.]+$/u, '');
			return exports.map(step => {
				const { format: exportFormat, outputFileName } = audacity41ExportSettings(step, { title });
				const extension = exportFormat === 'ogg-vorbis' ? 'ogg' : exportFormat;
				return sanitizeSuggestedFileName(outputFileName.toLowerCase().endsWith(`.${extension}`) ? outputFileName : `${outputFileName}.${extension}`);
			});
		},
	};
}

/** Disabled steps still need a recognized definition before they establish an intentional pass. */
function isKnownBatchStep(step: Readonly<Record<string, unknown>>) {
	if (!isMacroCommandStep(step)) return isEffectMacroStepType(step.type);
	try {
		normalizeMacroCommandStep(step);
		return true;
	} catch { return false; }
}

/** Run one temporary project at a time, with each export bound to its approved destination. */
export async function runMacroFileBatch<Input extends Readonly<{ name: string }>, Target>(
	ports: Readonly<{ createSession(input: Input, signal: AbortSignal): Promise<MacroFileBatchSession<Target>>;
		listSavedMacros?: () => readonly SavedMacroReference<Readonly<Record<string, unknown>>>[] }>,
	request: MacroFileBatchRequest<Input, Target>,
): Promise<readonly MacroFileBatchRow[]> {
	if (!request.items.length || request.items.length > 100) throw new RangeError('Choose between 1 and 100 input files.');
	const plan = prepareMacroFileBatch(request.macro, request.format, ports.listSavedMacros);
	if (request.items.length * plan.outputCount > 100) throw new RangeError('Choose a batch with at most 100 output files.');
	const items = request.items.map(item => ({ input: item.input, targets: 'targets' in item ? item.targets : [item.target] }));
	if (items.some(({ targets }) => targets.length !== plan.outputCount)) throw new RangeError('The batch output plan changed.');
	const rows: MacroFileBatchRow[] = [];
	for (const { input, targets } of items) {
		if (request.signal.aborted) { rows.push({ name: input.name, status: 'skipped' }); continue; }
		request.onProgress?.(rows.slice(), request.items.length, input.name);
		let session: MacroFileBatchSession<Target> | null = null;
		let row: MacroFileBatchRow;
		let cleanupMessage: string | undefined;
		try {
			request.signal.throwIfAborted();
			session = await ports.createSession(input, request.signal);
			request.signal.throwIfAborted();
			const activeSession = session;
			let nextOutput = 0;
			if (!plan.disabledPass) await session.run(plan.macro, request.resolveAudioInput, request.signal, plan.formats.length ? async step => {
				request.signal.throwIfAborted();
				const { format } = audacity41ExportSettings(step, {});
				if (format !== plan.formats[nextOutput]) throw new RangeError('The batch output plan changed.');
				const target = targets[nextOutput++]!;
				return await activeSession.export(target, format, request.signal, step);
			} : undefined);
			request.signal.throwIfAborted();
			if (!plan.formats.length) await session.export(targets[0]!, request.format, request.signal);
			else if (nextOutput !== plan.outputCount) throw new Error('The macro did not complete its planned exports.');
			row = { name: input.name, status: 'completed' };
		} catch (error) {
			row = { name: input.name, status: request.signal.aborted ? 'cancelled' : 'failed', message: thrownValueMessage(error) };
		} finally {
			try { await session?.dispose(); }
			catch (error) { cleanupMessage = thrownValueMessage(error); }
		}
		rows.push(cleanupMessage === undefined ? row : { ...row, cleanupMessage });
		request.onProgress?.(rows.slice(), request.items.length, null);
	}
	return rows;
}
