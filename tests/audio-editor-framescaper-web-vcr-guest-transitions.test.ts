/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { validateWebVcrDispatchResultV1 } from '../desktop/framescaper-web-vcr-contract.ts';
import type { FramescaperWebVcrBridgeV1 } from '../src/common/editor/controller/capture/framescaper-web-vcr-controller-types.ts';
import type { WebVcrSnapshot } from '../src/common/editor/web-vcr-domain.ts';
import { referenceFor, runtime } from './desktop-framescaper-web-vcr-runtime-fixture.ts';
import { deferred, remainsPending, settle } from './helpers/async-test-control.ts';
import { harness } from './helpers/web-vcr-controller-fixture.ts';

const OWNER = Object.freeze({});

function fixture(options: Readonly<{
	clearStorageData?: () => Promise<void>;
	observerStartup?: (start: number) => Promise<void>;
	onOpen?: (snapshot: Readonly<WebVcrSnapshot>) => Promise<void>;
}> = {}) {
	let listener: Parameters<FramescaperWebVcrBridgeV1['subscribe']>[0] | null = null;
	const publishSnapshot = (snapshot: Readonly<WebVcrSnapshot>) => listener?.(snapshot);
	const native = runtime({ clearStorageData: options.clearStorageData, observerStartup: options.observerStartup,
		publishSnapshot: (snapshot, owner) => { if (owner === OWNER) publishSnapshot(snapshot); },
	});
	const bridge: FramescaperWebVcrBridgeV1 = {
		async handshake() { return native.value.handshake(); },
		async open(request) {
			const opened = await native.value.open(OWNER, request);
			await options.onOpen?.(opened);
			return opened;
		},
		async dispatch(command) { return validateWebVcrDispatchResultV1(await native.value.dispatch(OWNER, command)); },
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

test('Close retires a viewport replacement already opening without restarting capture preview', async (context) => {
	const replacementStarted = deferred<void>();
	const replacementFinished = deferred<void>();
	const f = fixture({
		async observerStartup(start) {
			if (start === 2) { replacementStarted.resolve(); await replacementFinished.promise; }
		},
	});
	context.after(() => f.native.value.dispose());
	await f.controller.initialize();
	await f.controller.actions.activate();
	const replacing = f.controller.actions.setResolution('720p');
	await replacementStarted.promise;
	const closing = f.controller.actions.close();
	const waitedForReplacement = await remainsPending(closing);
	replacementFinished.resolve();
	await Promise.all([replacing, closing]);

	assert.equal(f.calls.filter((call) => call === 'preview:display,system-audio').length, 1);
	assert.deepEqual(f.native.windows.map((window) => window.isDestroyed()), [true, true]);
	assert.equal(f.controller.snapshot.phase, 'closed');
	assert.equal(f.capture.state.phase, 'inactive');
	assert.equal(waitedForReplacement, true);
});

for (const recording of [false, true]) {
	test(`native window close ${recording ? 'seals the active take' : 'retires idle preview'}`, async (context) => {
		const f = fixture();
		context.after(() => f.native.value.dispose());
		await f.controller.initialize();
		await f.controller.actions.activate();
		const guest = f.native.snapshots.at(-1);
		assert.ok(guest?.sessionId);
		if (recording) {
			await f.controller.actions.setAutoCrop(false);
			await f.controller.actions.record();
			assert.equal(f.capture.state.phase, 'recording');
		}
		f.native.windows[0]?.destroy();
		await settle();

		assert.equal(f.controller.snapshot.phase, recording ? 'recovery' : 'closed');
		assert.equal(f.capture.state.phase, recording ? 'recovery' : 'inactive');
		assert.equal(f.calls.filter((call) => call === 'seal').length, recording ? 1 : 0);
		assert.equal(f.native.observerDisposals, 1);
		assert.throws(() => f.native.value.prepareCapture(OWNER, referenceFor(guest)), /stale|not idle/iu);
		if (!recording) {
			await f.controller.actions.activate();
			assert.deepEqual(f.native.windows.map((window) => window.isDestroyed()), [true, false]);
		}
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


for (const fails of [false, true]) {
	test(`an old Web VCR clear cannot reopen after a newer owner takes over (${fails ? 'storage fails' : 'storage clears'})`, async (context) => {
		const storageStarted = deferred<void>();
		const storageFinished = deferred<void>();
		const f = fixture({ async clearStorageData() { storageStarted.resolve(); await storageFinished.promise; } });
		context.after(() => f.native.value.dispose());
		await f.controller.initialize();
		await f.controller.actions.activate();
		const firstClear = f.controller.actions.clearBrowserData().then(() => null, (error: unknown) => error);
		await storageStarted.promise;
		const secondOwner = Object.freeze({});
		const secondGuest = await f.native.value.open(secondOwner, { resolution: '1080p' });

		if (fails) storageFinished.reject(new Error('private browser-storage path refused clearing'));
		else storageFinished.resolve();
		const firstError = await firstClear;
		const result = await f.native.value.dispatch(secondOwner, {
			...referenceFor(secondGuest), kind: 'set-monitor-muted', muted: true,
		});
		assert.ok(result.kind === 'snapshot');
		assert.equal(result.snapshot.monitorMuted, true);
		if (fails) {
			assert.ok(firstError instanceof Error);
			assert.equal(firstError.message, 'Web VCR browser data could not be cleared.');
		} else assert.equal(firstError, null);
		assert.equal(f.controller.snapshot.phase, 'closed');
		assert.equal(f.capture.state.phase, 'inactive');
		assert.equal(f.native.windows.length, 2);
		assert.equal(f.native.windows.filter((window) => !window.isDestroyed()).length, 1);
	});
}


test('a newer Web VCR owner also retires a clear replacement whose guest startup is pending', async (context) => {
	const replacementStarted = deferred<void>();
	const replacementFinished = deferred<void>();
	const f = fixture({
		async observerStartup(start) {
			if (start === 2) { replacementStarted.resolve(); await replacementFinished.promise; }
		},
	});
	context.after(() => f.native.value.dispose());
	await f.controller.initialize();
	await f.controller.actions.activate();
	const firstClear = f.controller.actions.clearBrowserData();
	await replacementStarted.promise;
	const secondOwner = Object.freeze({});
	const secondGuest = await f.native.value.open(secondOwner, { resolution: '1080p' });
	replacementFinished.resolve();
	await firstClear;
	await settle();

	assert.equal(f.controller.snapshot.phase, 'closed');
	assert.equal(f.capture.state.phase, 'inactive');
	assert.deepEqual(f.native.windows.map((window) => window.isDestroyed()), [true, true, false]);
	assert.equal(f.native.value.prepareCapture(secondOwner, referenceFor(secondGuest)).generation, secondGuest.generation);
});
