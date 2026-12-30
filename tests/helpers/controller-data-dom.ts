/* SPDX-License-Identifier: AGPL-3.0-only */

import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import assert from 'node:assert/strict';
import { installReactTestDom } from './react-test-dom.ts';
import { captureTestProperty } from './test-property-override.ts';
import { captureReactActEnvironment } from './react-act-environment.ts';

/** Supply only DOM hosting; controller state, commands and persistence remain the product owners. */
export function mountControllerDataDom() {
	const dom = installReactTestDom();
	const actEnvironment = captureReactActEnvironment();
	const restoreReact = captureTestProperty(globalThis, 'React');
	actEnvironment.enable();
	Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
	const root = createRoot(dom.container as unknown as Element);
	let pending: Promise<unknown> | undefined;
	return { dom,
		run(operation: () => unknown): Promise<unknown> { pending = Promise.resolve().then(operation); return pending; },
		async settle(): Promise<void> { await pending; },
		async render(node: ReactNode): Promise<void> { await act(async () => { root.render(node); }); },
		async dispose(): Promise<void> {
			try { await act(async () => { await pending; root.unmount(); }); }
			finally {
				dom.restore(); actEnvironment.restore();
				restoreReact();
			}
		},
	};
}

/** Await the real subscribed publication without repeating the UI's command in the test. */
export async function waitForControllerDataState<State>(port: Readonly<{
	getSnapshot(): State; subscribe(listener: () => void): () => void;
}>, predicate: (state: State) => boolean, message: string): Promise<void> {
	if (predicate(port.getSnapshot())) return;
	await new Promise<void>((resolve, reject) => {
		let unsubscribe: () => void = () => undefined;
		const timer = setTimeout(() => {
			unsubscribe();
			try { assert.ok(predicate(port.getSnapshot()), message); resolve(); } catch (cause) { reject(cause); }
		}, 5_000);
		const check = () => {
			if (!predicate(port.getSnapshot())) return;
			clearTimeout(timer); unsubscribe(); resolve();
		};
		unsubscribe = port.subscribe(check);
		check();
	});
}
