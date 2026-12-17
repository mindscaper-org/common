/* SPDX-License-Identifier: AGPL-3.0-only */

import type { MacroAudioInputResolver } from '../../macro-audio-input.ts';
import { sanitizeSuggestedFileName } from '../../portable-save-file-name.ts';
import { audacity41ExportSettings, isAudacity41ExportStep } from '../../audacity-41-export-step.ts';
import type { Audacity41NativeStep } from '../../audacity-41-macro-step.ts';
import { audacity41StepForCommand, isMacroCommandStep } from '../../macro-command-steps.ts';
import { expandAudacityMacroReferences, type SavedMacroReference } from './internal/macro/audacity-macro-references.ts';

export type MacroFileBatchDefinition =
	| Readonly<{ kind: 'script'; name: string; source: string }>
	| Readonly<{ kind: 'steps'; name: string; effects: readonly Readonly<Record<string, unknown>>[] }>;
export type MacroFileBatchFormat = 'wav' | 'flac' | 'mp3' | 'ogg-vorbis';
export interface MacroFileBatchRow {
	readonly name: string;
	readonly status: 'completed' | 'failed' | 'cancelled' | 'skipped';
	readonly message?: string;
}
export interface MacroFileBatchRequest<Input = Readonly<{ name: string }>, Target = unknown> {
	readonly macro: MacroFileBatchDefinition;
	readonly items: readonly Readonly<{ input: Input; target: Target }>[];
	readonly format: MacroFileBatchFormat;
	readonly signal: AbortSignal;
	readonly resolveAudioInput?: MacroAudioInputResolver;
	readonly onProgress?: (rows: readonly MacroFileBatchRow[], total: number, current: string | null) => void;
}
export interface MacroFileBatchSession<Target> {
	run(macro: MacroFileBatchDefinition, resolver: MacroAudioInputResolver | undefined, signal: AbortSignal): Promise<unknown>;
	export(target: Target, format: MacroFileBatchFormat, signal: AbortSignal, nativeStep?: Audacity41NativeStep): Promise<unknown>;
	dispose(): Promise<unknown>;
}

export function macroFileBatchOutputName(inputName: string, format: MacroFileBatchFormat): string {
	const stem = sanitizeSuggestedFileName(inputName).replace(/\.[^.]+$/u, '').slice(0, 120);
	return `${stem}-processed.${format === 'ogg-vorbis' ? 'ogg' : format}`;
}

export function prepareMacroFileBatch(macro: MacroFileBatchDefinition, format: MacroFileBatchFormat,
	listSavedMacros: () => readonly SavedMacroReference<Readonly<Record<string, unknown>>>[] = () => []) {
	const effects = macro.kind === 'steps' ? expandAudacityMacroReferences(macro.effects, listSavedMacros) : [];
	const native = effects.map(step => isMacroCommandStep(step) ? audacity41StepForCommand(step) : null);
	const firstExport = native.findIndex(step => step !== null && isAudacity41ExportStep(step));
	const nativeExport = firstExport < 0 ? null : native[firstExport]!;
	if (nativeExport && firstExport !== effects.length - 1) throw new RangeError('File batches require one Export Audio step at the end of the macro.');
	const exportFormat = nativeExport ? audacity41ExportSettings(nativeExport, {}).format as MacroFileBatchFormat : format;
	return {
		format: exportFormat,
		nativeExport,
		macro: macro.kind === 'steps' ? { ...macro, effects: nativeExport ? effects.slice(0, -1) : effects } : macro,
		outputName(inputName: string): string {
			if (!nativeExport) return macroFileBatchOutputName(inputName, format);
			const title = inputName.replace(/\.[^.]+$/u, '');
			const { outputFileName } = audacity41ExportSettings(nativeExport, { title });
			const extension = exportFormat === 'ogg-vorbis' ? 'ogg' : exportFormat;
			return sanitizeSuggestedFileName(outputFileName.endsWith(`.${extension}`) ? outputFileName : `${outputFileName}.${extension}`);
		},
	};
}

/** One temporary project at a time; an unsuccessful program never exports its input. */
export async function runMacroFileBatch<Input extends Readonly<{ name: string }>, Target>(
	ports: Readonly<{ createSession(input: Input, signal: AbortSignal): Promise<MacroFileBatchSession<Target>>;
		listSavedMacros?: () => readonly SavedMacroReference<Readonly<Record<string, unknown>>>[] }>,
	request: MacroFileBatchRequest<Input, Target>,
): Promise<readonly MacroFileBatchRow[]> {
	if (!request.items.length || request.items.length > 100) throw new RangeError('Choose between 1 and 100 input files.');
	const plan = prepareMacroFileBatch(request.macro, request.format, ports.listSavedMacros);
	const rows: MacroFileBatchRow[] = [];
	for (const { input, target } of request.items) {
		if (request.signal.aborted) { rows.push({ name: input.name, status: 'skipped' }); continue; }
		request.onProgress?.(rows.slice(), request.items.length, input.name);
		let session: MacroFileBatchSession<Target> | null = null;
		let row: MacroFileBatchRow;
		try {
			request.signal.throwIfAborted();
			session = await ports.createSession(input, request.signal);
			request.signal.throwIfAborted();
			if (!plan.nativeExport || plan.macro.kind !== 'steps' || plan.macro.effects.length) {
				await session.run(plan.macro, request.resolveAudioInput, request.signal);
			}
			request.signal.throwIfAborted();
			await session.export(target, plan.format, request.signal, plan.nativeExport ?? undefined);
			row = { name: input.name, status: 'completed' };
		} catch (error) {
			row = { name: input.name, status: request.signal.aborted ? 'cancelled' : 'failed', message: error instanceof Error ? error.message : String(error) };
		} finally {
			try { await session?.dispose(); }
			catch (error) { row = { name: input.name, status: 'failed', message: error instanceof Error ? error.message : String(error) }; }
		}
		rows.push(row!);
		request.onProgress?.(rows.slice(), request.items.length, null);
	}
	return rows;
}
