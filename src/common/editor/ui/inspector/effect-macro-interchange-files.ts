/* SPDX-License-Identifier: AGPL-3.0-only */

import { audacityMacroFileLimitError } from '../../audacity-macro-parser-failure.ts';
import { parseAudacityEffectMacro, serializeAudacityEffectMacro } from '../../effect-macros.js';
import { macroFileName } from './inspector-helpers.ts';

export async function readEffectMacroInterchangeFile(file: File, fallbackName: string) {
	if (file.size > 1024 * 1024) throw audacityMacroFileLimitError();
	const { readTextFileWithBom } = await import('../../bom-marked-text.ts');
	const source = await readTextFileWithBom(file);
	const first = source.trimStart()[0];
	const namedNative = /\.aumacro$/iu.test(file.name);
	const hasTextCommand = /^[ \t]*[A-Za-z][A-Za-z0-9_-]*[ \t]*:/mu.test(source);
	if ((namedNative || first === '{') && (!hasTextCommand || first === '[')) {
		const { parseAudacity41Macro } = await import('../../macro-script/audacity-41-macro.ts');
		const parsed = parseAudacity41Macro(source);
		return { ...parsed, warning: parsed.unavailableCommands.length
			? { key: 'macroUnavailableCommands', parameters: { commands: parsed.unavailableCommands.join(', ') } } : null };
	}
	const parsed = parseAudacityEffectMacro(source);
	return { ...parsed, name: file.name.replace(/\.(?:txt|aumacro)$/iu, '').trim() || fallbackName, warning: parsed.ignoredCommands.length
		? { key: 'macroUnsupportedCommands', parameters: { commands: parsed.ignoredCommands.join(', ') } } : null };
}

export async function prepareEffectMacroInterchangeDownload(name: string, effects: readonly unknown[], audacity41: boolean) {
	const text = audacity41
		? (await import('../../macro-script/audacity-41-macro.ts')).serializeAudacity41Macro(name, effects)
		: String(serializeAudacityEffectMacro(effects));
	return { text, filename: `${macroFileName(name)}.${audacity41 ? 'aumacro' : 'txt'}` };
}
