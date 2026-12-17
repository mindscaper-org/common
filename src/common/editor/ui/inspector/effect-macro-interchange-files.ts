/* SPDX-License-Identifier: AGPL-3.0-only */

import { audacityMacroFileLimitError } from '../../audacity-macro-parser-failure.ts';
import { parseAudacityEffectMacro, serializeAudacityEffectMacro } from '../../effect-macros.js';
import { macroFileName } from './inspector-helpers.ts';

export async function readEffectMacroInterchangeFile(file: File, fallbackName: string) {
	if (file.size > 1024 * 1024) throw audacityMacroFileLimitError();
	const source = await file.text();
	if (/\.aumacro$/iu.test(file.name)) {
		const { parseAudacity41Macro } = await import('../../macro-script/audacity-41-macro.ts');
		return parseAudacity41Macro(source);
	}
	const parsed = parseAudacityEffectMacro(source);
	return { ...parsed, name: file.name.replace(/\.txt$/iu, '').trim() || fallbackName };
}

export async function prepareEffectMacroInterchangeDownload(name: string, effects: readonly unknown[], audacity41: boolean) {
	const text = audacity41
		? (await import('../../macro-script/audacity-41-macro.ts')).serializeAudacity41Macro(name, effects)
		: String(serializeAudacityEffectMacro(effects));
	return { text, filename: `${macroFileName(name)}.${audacity41 ? 'aumacro' : 'txt'}` };
}
