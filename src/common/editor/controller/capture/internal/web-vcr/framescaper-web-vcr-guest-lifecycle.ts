/* SPDX-License-Identifier: AGPL-3.0-only */

/** Serializes guest opening and retirement without letting a retired opening regain ownership. */
export function createFramescaperWebVcrGuestLifecycle() {
	let generation = 0;
	let pending: Promise<void> | null = null;
	let pendingKind: 'activate' | 'close' | null = null;
	function reserve(kind: 'activate' | 'close', action: () => Promise<void>): Promise<void> {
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
	return Object.freeze({
		activate(action: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
			if (pendingKind === 'activate' && pending) return pending;
			const reservation = ++generation;
			const isCurrent = () => generation === reservation;
			const previous = pending;
			const run = () => isCurrent() ? action(isCurrent) : Promise.resolve();
			return reserve('activate', () => previous ? previous.catch(() => undefined).then(run) : run());
		},
		close(action: (opening: Promise<void> | null) => Promise<void>): Promise<void> {
			if (pendingKind === 'close' && pending) return pending;
			generation += 1;
			const opening = pending;
			return reserve('close', () => action(opening));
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
