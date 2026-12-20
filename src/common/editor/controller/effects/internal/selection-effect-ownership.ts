/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	isCurrentAssertion,
	type EditorControllerLifetime,
	type EditorProjectToken,
	type EditorTaskScope,
} from '../../shared/lifecycle.ts';

interface SelectionEffectOwnerPorts {
	readonly lifetime: EditorControllerLifetime;
	readonly captureProject: () => EditorProjectToken;
	readonly assertProject: (project: EditorProjectToken) => void;
	readonly cancelSelectionWorkers?: () => void;
	readonly publishDocumentSnapshot: () => void;
	readonly batchPresentation?: (mutation: () => void) => void;
	readonly state: { audacityEffectProcessing: boolean };
}

interface SelectionEffectOwnership {
	readonly task: EditorTaskScope;
	readonly project: EditorProjectToken;
}

export function createSelectionEffectOwnership(d: SelectionEffectOwnerPorts) {
	const pending = new Set<Promise<Readonly<{ error: unknown }> | null>>();
	let active: SelectionEffectOwnership | null = null;
	const projectIsCurrent = (owner: SelectionEffectOwnership) =>
		isCurrentAssertion(() => d.assertProject(owner.project));
	const taskIsCurrent = (owner: SelectionEffectOwnership) =>
		isCurrentAssertion(() => owner.task.assertCurrent());

	function cancel(): boolean {
		if (!active || !taskIsCurrent(active) || !projectIsCurrent(active)) return false;
		const { task } = active;
		active = null;
		task.abort(new DOMException('The selection effect was cancelled.', 'AbortError'));
		d.cancelSelectionWorkers?.();
		d.state.audacityEffectProcessing = false;
		d.publishDocumentSnapshot();
		return true;
	}

	return Object.freeze({
		run<Output>(operation: () => Promise<Output>): Promise<Output> {
			const execution = operation();
			const settled = execution.then(() => null, (error: unknown) => ({ error }));
			pending.add(settled);
			void settled.then(() => { pending.delete(settled); });
			return execution;
		},
		async cancelAndSettle(): Promise<void> {
			const owned = [...pending];
			cancel();
			for (const result of await Promise.all(owned)) {
				if (result && !(result.error instanceof Error && result.error.name === 'AbortError')) throw result.error;
			}
		},
		begin(): SelectionEffectOwnership {
			active = { task: d.lifetime.startTask('selection-effect-apply'), project: d.captureProject() };
			return active;
		},
		assertCurrent(owner: SelectionEffectOwnership): void {
			owner.task.assertCurrent();
			d.assertProject(owner.project);
		},
		finish(owner: SelectionEffectOwnership): void {
			const finish = (): void => {
				if (taskIsCurrent(owner)) {
					d.state.audacityEffectProcessing = false;
					if (projectIsCurrent(owner)) d.publishDocumentSnapshot();
				}
				owner.task.finish();
			};
			if (d.batchPresentation) d.batchPresentation(finish); else finish();
		},
		release(owner: SelectionEffectOwnership): void {
			if (active === owner) active = null;
		},
		cancel,
	});
}
