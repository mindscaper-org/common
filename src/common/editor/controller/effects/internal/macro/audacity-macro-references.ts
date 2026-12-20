/* SPDX-License-Identifier: AGPL-3.0-only */

import { audacity41StepForCommand, isMacroCommandStep } from '../../../../macro-command-steps.ts';

type Step = Readonly<Record<string, unknown>>;
export type SavedMacroReference<Command extends Step> = Readonly<{ name: string; effects: readonly Command[] }>;

/** Resolve the entire call graph before a macro can edit the project. */
export function expandAudacityMacroReferences<Command extends Step>(
	steps: readonly Command[],
	listSavedMacros: () => readonly SavedMacroReference<Command>[],
): readonly Command[] {
	return planAudacityMacroReferences(steps, listSavedMacros).effects;
}

export function planAudacityMacroReferences<Command extends Step>(
	steps: readonly Command[],
	listSavedMacros: () => readonly SavedMacroReference<Command>[],
	isKnownDisabledStep: (step: Command) => boolean = () => false,
): { readonly effects: readonly Command[]; readonly disabledPass: boolean } {
	let library: readonly SavedMacroReference<Command>[] | undefined;
	const output: Command[] = [];
	const active = new Set<string>();
	let visits = 0;
	let explicitBypass = true;
	visit(steps);
	return { effects: output, disabledPass: explicitBypass && output.length === 0 };

	function visit(sequence: readonly Command[]): void {
		// An empty definition or a skipped unavailable effect does not establish an authored bypass.
		if (!sequence.length) explicitBypass = false;
		for (const step of sequence) {
			if (step?.type === 'missing') { explicitBypass = false; continue; }
			if (step?.enabled === false) {
				explicitBypass &&= isKnownDisabledStep(step);
				continue;
			}
			visits += 1;
			if (visits > 256) throw new RangeError('This macro and its references contain too many steps.');
			const native = isMacroCommandStep(step) ? audacity41StepForCommand(step) : null;
			if (!native || !('macro' in native)) { output.push(step); continue; }
			const { macro } = native;
			if (active.has(macro)) throw new RangeError(`Recursive macro reference to ${JSON.stringify(macro)}.`);
			library ??= listSavedMacros();
			const matches = library.filter(saved => saved.name === macro);
			if (!matches.length) throw new ReferenceError(`Import or create the referenced macro ${JSON.stringify(macro)} first.`);
			if (matches.length > 1) throw new RangeError(`More than one saved macro is named ${JSON.stringify(macro)}.`);
			active.add(macro);
			visit(matches[0]!.effects);
			active.delete(macro);
		}
	}
}
