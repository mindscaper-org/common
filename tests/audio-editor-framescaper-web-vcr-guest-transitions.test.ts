/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { FramescaperWebVcrBridgeV1 } from '../src/common/editor/controller/capture/framescaper-web-vcr-controller-types.ts';
import type { WebVcrSnapshot } from '../src/common/editor/web-vcr-domain.ts';
import { referenceFor, runtime } from './desktop-framescaper-web-vcr-runtime-fixture.ts';
import { deferred, remainsPending, settle } from './helpers/async-test-control.ts';
import { harness } from './helpers/web-vcr-controller-fixture.ts';

const OWNER = Object.freeze({});

function fixture(options: Readonly<{
	clearStorageData?: () => Promise<void>;
	onOpen?: (snapshot: Readonly<WebVcrSnapshot>) => Promise<void>;
}> = {}) {
	let listener: Parameters<FramescaperWebVcrBridgeV1['subscribe']>[0] | null = null;
	const publishSnapshot = (snapshot: Readonly<WebVcrSnapshot>) => listener?.(snapshot);
	const native = runtime({ clearStorageData: options.clearStorageData, publishSnapshot });
	const bridge: FramescaperWebVcrBridgeV1 = {
		async handshake() { return native.value.handshake(); },
		async open(request) {
			const opened = await native.value.open(OWNER, request);
			await options.onOpen?.(opened);
			return opened;
		},
		dispatch: (command) => native.value.dispatch(OWNER, command),
		async prepareCapture(reference) { return native.value.prepareCapture(OWNER, reference); },
		setCaptureState: (request) => native.value.setCaptureState(OWNER, request),
		subscribe(callback) { listener = callback; return () => { listener = null; }; },
		async dispose(reference) { return native.value.disposeSession(OWNER, reference); },
	};
	return { native, publishSnapshot, ...harness({ bridge }) };
}

for (const fails of [false, true]) {
	test(`Close retires an in-flight browser-data clear (${fails ? 'storage fails' : 'storage clears'})`, async (context) => {
		const storageStarted = deferred<void>();
		const storageFinished = deferred<void>();
		const failure = new Error('browser storage could not be cleared');
		const f = fixture({ async clearStorageData() { storageStarted.resolve(); await storageFinished.promise; } });
		context.after(() => f.native.value.dispose());
		await f.controller.initialize();
		await f.controller.actions.activate();
		const clearing = f.controller.actions.clearBrowserData().then(() => null, (error: unknown) => error);
		await storageStarted.promise;
		const closing = f.controller.actions.close();
		const waitedForClear = await remainsPending(closing);
		if (fails) storageFinished.reject(failure);
		else storageFinished.resolve();
		const [reportedFailure] = await Promise.all([clearing, closing]);

		assert.equal(reportedFailure, fails ? failure : null);
		assert.equal(f.controller.snapshot.phase, 'closed');
		assert.equal(f.capture.state.phase, 'inactive');
		assert.ok(f.native.windows.every((window) => window.isDestroyed()));
		assert.equal(waitedForClear, true);
	});
}

test('a ready open acknowledgement cannot request preview after that guest closed', async (context) => {
	const ready = deferred<Readonly<WebVcrSnapshot>>();
	const acknowledge = deferred<void>();
	const f = fixture({ async onOpen(opened) { ready.resolve(opened); await acknowledge.promise; } });
	context.after(() => f.native.value.dispose());
	await f.controller.initialize();
	const opening = f.controller.actions.activate();
	const previous = await ready.promise;
	const result = await f.native.value.dispatch(OWNER, { ...referenceFor(previous), kind: 'close-session' });
	assert.ok(result.kind === 'snapshot');
	f.publishSnapshot(result.snapshot);
	await settle();
	acknowledge.resolve();
	await opening;

	assert.equal(f.controller.snapshot.phase, 'closed');
	assert.equal(f.capture.state.phase, 'inactive');
	assert.equal(f.calls.includes('preview:display,system-audio'), false);
});
