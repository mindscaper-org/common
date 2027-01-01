/* SPDX-License-Identifier: AGPL-3.0-only */

export function deferred<Value>() {
	let resolve!: (value: Value | PromiseLike<Value>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<Value>((accept, decline) => { resolve = accept; reject = decline; });
	return { promise, resolve, reject };
}

export function deferredResolution<Value>() {
	const { promise, resolve } = deferred<Value>();
	return { promise, resolve };
}

export function deferredSignal() {
	return deferredResolution<void>();
}
