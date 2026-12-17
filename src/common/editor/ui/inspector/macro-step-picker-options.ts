/* SPDX-License-Identifier: AGPL-3.0-only */

import { AUDACITY_41_NATIVE_STEP, type Audacity41NativeStep } from '../../audacity-41-macro-step.ts';
import { AUDACITY_41_EXPORT_HANDLER } from '../../audacity-41-export-step.ts';
import { AUDACITY_41_SELECT_HANDLER } from '../../audacity-41-select-step.ts';
import { createMacroCommandStep, macroCommandStepCommands, type MacroCommandStep } from '../../macro-command-steps.ts';
import { formatLocalizedTemplate } from '../localization-template.ts';

type Option = Readonly<{ value: string; label: string; create(): MacroCommandStep }>;
type Copy = Readonly<{ macroReferenceStep?: string; macroNativeSelectStep?: string; macroNativeExportStep?: string; macroNativeStepData?: string }>;

export function macroStepPickerOptions(macros: readonly Readonly<{ id: string; name: string }>[], currentId: string | null, copy: Copy): readonly Option[] {
	const names = new Map<string, number>();
	for (const { name } of macros) names.set(name, (names.get(name) ?? 0) + 1);
	const nativeOption = (value: string, label: string, step: Audacity41NativeStep): Option => ({
		value, label, create: () => createMacroCommandStep(AUDACITY_41_NATIVE_STEP, { params: { step } }),
	});
	return [
		...macroCommandStepCommands().map(command => ({
			value: `command:${command}`, label: command, create: () => createMacroCommandStep(command),
		})),
		nativeOption('native:select', copy.macroNativeSelectStep ?? 'Select (Audacity 4.1)',
			{ custom: AUDACITY_41_SELECT_HANDLER, data: { time: 'WholeProject', tracks: 'All' } }),
		nativeOption('native:command', copy.macroNativeStepData ?? 'Audacity step (JSON)',
			{ command: 'command://trackedit/select-all', params: {} }),
		...(['WAV', 'FLAC', 'MP3', 'Ogg'] as const).map(format => nativeOption(`native:export:${format}`,
			formatLocalizedTemplate(copy.macroNativeExportStep ?? 'Export {format} (Audacity 4.1)', { format }),
			{ custom: AUDACITY_41_EXPORT_HANDLER, data: { format: format.toLowerCase(), fileName: '{ProjectName}' } })),
		...macros.filter(macro => macro.id !== currentId && names.get(macro.name) === 1)
			.map(macro => nativeOption(`reference:${macro.id}`,
				formatLocalizedTemplate(copy.macroReferenceStep ?? 'Run macro {name}', { name: macro.name }), { macro: macro.name })),
	];
}
