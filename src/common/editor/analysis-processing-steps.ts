/* SPDX-License-Identifier: AGPL-3.0-only */

export function finishAnalysisSteps<Result>(steps: Iterator<void, Result>): Result {
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
	}
}

/** Use the same DSP steps outside the worker with a bounded host-task slice. */
export async function finishAnalysisStepsCooperatively<Result>(steps: Iterator<void, Result>, signal?: AbortSignal): Promise<Result> {
	let started = performance.now();
	let completed = 0;
	try {
		for (;;) {
			signal?.throwIfAborted();
			const step = steps.next();
			if (step.done) return step.value;
			if (++completed < 16 && performance.now() - started < 8) continue;
			await new Promise<void>(resolve => { setTimeout(resolve, 0); });
			started = performance.now();
			completed = 0;
		}
	} finally {
		steps.return?.();
	}
}
