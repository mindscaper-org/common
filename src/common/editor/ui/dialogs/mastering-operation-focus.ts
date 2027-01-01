/* SPDX-License-Identifier: AGPL-3.0-only */

import type { MasteringSequenceDialogOperation } from './soundscaper-mastering-sequence-operation.ts';
import { clampUpperFirst } from '../../../foundation/number-clamp.ts';

/** Recover controls replaced by a mastering entry save or removal. */
export function masteringOperationFocusFallback(
	command: MasteringSequenceDialogOperation,
	ownerDocument: Document = document,
): (() => HTMLElement | null) | undefined {
	if (command.type !== 'batch' && command.type !== 'mastering-sequence/remove'
		&& command.type !== 'mastering-sequence/entry-remove') return undefined;
	const target = ownerDocument.activeElement;
	const editor = target?.closest<HTMLElement>('[data-soundscaper-mastering-sequence-editor]');
	if (!target || !editor) return undefined;
	if (command.type === 'batch') {
		const entryId = target.closest<HTMLElement>('[data-mastering-entry]')?.dataset.masteringEntry;
		if (!entryId || !command.commands.some(item => 'entryId' in item && item.entryId === entryId)) return undefined;
		const name = target.getAttribute('name');
		return () => {
			const entry = [...editor.querySelectorAll<HTMLFormElement>('[data-mastering-entry]')]
				.find(form => form.dataset.masteringEntry === entryId);
			const field = name ? entry?.elements.namedItem(name) : null;
			return field instanceof HTMLElement ? field : entry?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null;
		};
	}
	if (command.type === 'mastering-sequence/remove') return () => (
		editor.querySelector('[data-mastering-action="remove-sequence"]')
		?? editor.querySelector('[data-mastering-action="new-sequence"]')
	);
	const entries = [...editor.querySelectorAll<HTMLElement>('[data-mastering-entry]')];
	const index = entries.findIndex(entry => entry.contains(target));
	return () => {
		const remaining = editor.querySelectorAll<HTMLElement>('[data-mastering-entry]');
		return remaining[clampUpperFirst(index, 0, remaining.length - 1)]
			?.querySelector('[data-mastering-action="remove-entry"]')
			?? editor.querySelector('[data-mastering-action="add-entry"]');
	};
}
