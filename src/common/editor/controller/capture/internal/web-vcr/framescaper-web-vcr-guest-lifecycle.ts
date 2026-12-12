/* SPDX-License-Identifier: AGPL-3.0-only */

type GuestTransition = 'activate' | 'replace' | 'close';

/** Serializes guest opening, replacement, and retirement. */
export function createFramescaperWebVcrGuestLifecycle() {
	let generation = 0;
	let pending: Promise<void> | null = null;
	let pendingKind: GuestTransition | null = null;
	function reserve(kind: GuestTransition, action: () => Promise<void>): Promise<void> {
		let resolve!: () => void;
		let reject!: (error: unknown) => void;
		const operation = new Promise<void>((accept, decline) => { resolve = accept; reject = decline; });
		pending = operation;
		pendingKind = kind;
		void operation.finally(() => {
			if (pending === operation) { pending = null; pendingKind = null; }
		}).catch(() => undefined);
		try { void action().then(resolve, reject); } catch (error) { reject(error); }
		return operation;
	}
	function begin(kind: 'activate' | 'replace', action: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
		if (pendingKind === kind && pending) return pending;
		const reservation = ++generation;
		const isCurrent = () => generation === reservation;
		const previous = pending;
		const run = () => isCurrent() ? action(isCurrent) : Promise.resolve();
		return reserve(kind, () => previous ? previous.catch(() => undefined).then(run) : run());
	}
	return Object.freeze({
		get replacing() { return pendingKind === 'replace'; },
		activate: (action: Parameters<typeof begin>[1]) => begin('activate', action),
		replace: (action: Parameters<typeof begin>[1]) => begin('replace', action),
		close(action: (transition: Promise<void> | null) => Promise<void>): Promise<void> {
			if (pendingKind === 'close' && pending) return pending;
			generation += 1;
			const transition = pending;
			return reserve('close', () => action(transition));
		},
	});
}

export async function settleWebVcrGuestTeardown(
	...steps: readonly (() => PromiseLike<void> | void)[]
): Promise<void> {
	const failures: unknown[] = [];
	for (const step of steps) {
		try { await step(); } catch (error) { failures.push(error); }
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length) throw new AggregateError(failures, 'Web VCR guest teardown failed.');
}
