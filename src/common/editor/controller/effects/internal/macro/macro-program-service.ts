/* SPDX-License-Identifier: AGPL-3.0-only */

import type { MacroTransactionMetadata } from '../../macro-transaction-metadata.ts';

/**
 * Running a macro whose steps are not all effects.
 *
 * Audacity's macro is a command script: it walks the steps in order, and each
 * one reads whatever the one before it left behind. Soundscaper's effect runner
 * cannot express that — it resolves one target up front and carries one buffer
 * to the end — so ordering lives here instead, and the runner keeps its job of
 * turning a run of effects into audio.
 *
 * Consecutive effect steps are handed over as one run, which is what preserves
 * the rack warming, the length-change reslicing and the single-buffer chain the
 * effect runner already does. A command step ends the run before it, and the
 * next run resolves its own target from whatever the command selected.
 */

import { audacity41StepForCommand, isMacroCommandStep, macroCommandStepLabel, type MacroCommandStep } from '../../../../macro-command-steps.ts';
import { audacityMacroMenuCommand } from '../../../../audacity-macro-menu-commands.ts';
import { expandAudacityMacroReferences, type SavedMacroReference } from './audacity-macro-references.ts';
import type { Audacity41NativeStep } from '../../../../audacity-41-macro-step.ts';
import { isAudacity41ExportStep } from '../../../../audacity-41-export-step.ts';

/** Flushing history is necessary before changing projects or calling commands which own history. */
const TRANSACTION_BOUNDARIES = new Set([
	'command://project/new', 'command://project/save', 'command://project/close', 'command://project/open-file',
	'command://project/open-cloud', 'command://project/open-cloud-audio-file',
	'command://trackedit/undo', 'command://trackedit/redo',
	'command://record/start', 'command://record/on-new-track', 'command://record/pause', 'command://record/stop',
	'command://playback/stop', 'command://playback/toggle-play-stop',
]);

export interface MacroProgramStep extends Readonly<Record<string, unknown>> {
	readonly id?: string;
	readonly type?: string;
	readonly enabled?: boolean;
}

export interface MacroProgramRequest {
	readonly name?: unknown;
	readonly effects?: readonly MacroProgramStep[];
	readonly steps?: readonly MacroProgramStep[];
	readonly exportNativeStep?: (step: Audacity41NativeStep) => Promise<unknown>;
}

export interface MacroProgramServiceRuntime {
	readonly runEffectMacro: (
		request: Readonly<{ name: string; effects: readonly MacroProgramStep[] }>,
	) => Promise<unknown>;
	readonly cancelEffectMacro: () => boolean;
	readonly runMacroCommand: (step: MacroCommandStep) => unknown;
	readonly beginMacroTransaction: () => Readonly<{
		commit(command: MacroTransactionMetadata): unknown;
		rollback(): unknown;
	}>;
	readonly isRunnableMacroCommand: (command: string) => boolean;
	readonly validateNativeStep?: (step: Audacity41NativeStep) => boolean | Promise<boolean>;
	readonly captureProjectAssertion?: () => () => void;
	readonly cancelNativeStep?: () => unknown;
	readonly listSavedMacros?: () => readonly SavedMacroReference<MacroProgramStep>[];
	readonly reportProgress?: (done: number, total: number, label: string) => void;
	readonly untitledMacroName: string;
}

export function createMacroProgramService(runtime: MacroProgramServiceRuntime) {
	let cancelled = false;
	let running = false;

	return Object.freeze({ runMacroProgram, cancelMacroProgram });

	async function runMacroProgram(request: MacroProgramRequest = {}): Promise<true | null> {
		if (running) throw new Error('A macro is already running.');
		const steps = expandAudacityMacroReferences(request.steps ?? request.effects ?? [], runtime.listSavedMacros ?? (() => []));
		const name = String(request.name || runtime.untitledMacroName).trim() || runtime.untitledMacroName;

		// Parameterized selection steps don't commit. Bare editor commands can
		// insert, remove or render material, so they join the macro transaction
		// even when the macro has no effects at all.
		const runs = countEffectRuns(steps);
		const needsTransaction = runs > 1 || steps.some((step) => isMacroCommandStep(step)
			&& (audacityMacroMenuCommand(step.command) !== null || audacity41StepForCommand(step) !== null));
		cancelled = false;
		running = true;
		let applied = false;
		let transaction: ReturnType<MacroProgramServiceRuntime['beginMacroTransaction']> | null = null;
		const commit = () => {
			transaction?.commit({ type: 'macro/run', name, stepCount: steps.length });
			transaction = null;
		};
		try {
			const assertProject = runtime.captureProjectAssertion?.();
			await assertRunnable(steps, request.exportNativeStep);
			assertProject?.();
			let buffered: MacroProgramStep[] = [];
			for (const [index, step] of steps.entries()) {
				assertNotCancelled();
				runtime.reportProgress?.(index, steps.length, stepLabel(step));
				if (!isMacroCommandStep(step)) {
					if (needsTransaction) transaction ??= runtime.beginMacroTransaction();
					buffered.push(step);
					continue;
				}
				const outcome = await flush(buffered, name);
				if (outcome === 'blocked') return blocked(transaction);
				applied = outcome === 'applied' || applied;
				buffered = [];
				// The run just awaited may itself have been cancelled, so ask again
				// before the command that would otherwise follow it.
				assertNotCancelled();
				const native = audacity41StepForCommand(step);
				if (native && 'command' in native && TRANSACTION_BOUNDARIES.has(native.command)) commit();
				else if (needsTransaction) transaction ??= runtime.beginMacroTransaction();
				if (native && request.exportNativeStep && isAudacity41ExportStep(native)) await request.exportNativeStep(native);
				else await runtime.runMacroCommand(step);
				applied = true;
			}
			assertNotCancelled();
			const outcome = await flush(buffered, name);
			if (outcome === 'blocked') return blocked(transaction);
			applied = outcome === 'applied' || applied;
			assertNotCancelled();
			commit();
			runtime.reportProgress?.(steps.length, steps.length, name);
			return applied ? true : null;
		} catch (error) {
			transaction?.rollback();
			throw error;
		} finally {
			running = false;
		}
	}

	/**
	 * Stops the macro that is running. The effect run in flight is cancelled the
	 * way it always was; the loop around it stops before the next step, so a
	 * cancelled macro never starts work the user has already asked it not to do.
	 */
	function cancelMacroProgram(): boolean {
		const stopped = runtime.cancelEffectMacro();
		if (!running) return stopped;
		cancelled = true;
		void Promise.resolve(runtime.cancelNativeStep?.()).catch(() => undefined);
		return true;
	}

	/**
	 * Hand one run of effects to the effect runner.
	 *
	 * The runner answers `null` when the editor is already busy with another
	 * edit. The macro stops there rather than walking its remaining steps against
	 * a project that refused the first of them.
	 */
	async function flush(
		steps: readonly MacroProgramStep[],
		name: string,
	): Promise<'applied' | 'blocked' | 'empty'> {
		if (!steps.length) return 'empty';
		const result = await runtime.runEffectMacro({ name, effects: steps });
		return result === null ? 'blocked' : 'applied';
	}

	function blocked(transaction: ReturnType<MacroProgramServiceRuntime['beginMacroTransaction']> | null): null {
		transaction?.rollback();
		return null;
	}

	function assertNotCancelled(): void {
		if (!cancelled) return;
		throw Object.assign(new Error('The macro was cancelled.'), { name: 'AbortError' });
	}

	async function assertRunnable(steps: readonly MacroProgramStep[], exportNativeStep: MacroProgramRequest['exportNativeStep']): Promise<void> {
		// Every un-runnable step is named before anything is applied. A macro that
		// discovered its fortieth step was impossible would already have rewritten
		// the audio the first thirty-nine touched.
		for (const step of steps) {
			assertNotCancelled();
			if (!isMacroCommandStep(step)) continue;
			const native = audacity41StepForCommand(step);
			if (native && exportNativeStep && isAudacity41ExportStep(native)) continue;
			if (native ? await runtime.validateNativeStep?.(native) : runtime.isRunnableMacroCommand(step.command)) continue;
			throw new RangeError(`This macro contains the command ${macroCommandStepLabel(step)}, which this build cannot run.`);
		}
	}
}

/** How many separate runs of effects the steps fall into. */
function countEffectRuns(steps: readonly MacroProgramStep[]): number {
	let runs = 0;
	let inRun = false;
	for (const step of steps) {
		if (isMacroCommandStep(step)) {
			inRun = false;
			continue;
		}
		if (!inRun) runs += 1;
		inRun = true;
	}
	return runs;
}

function stepLabel(step: MacroProgramStep): string {
	return isMacroCommandStep(step) ? macroCommandStepLabel(step) : String(step.type ?? '');
}
