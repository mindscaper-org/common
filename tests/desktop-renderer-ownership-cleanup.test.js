/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { DesktopRendererOwnershipCleanup } from '../desktop/renderer-ownership-cleanup.js';
import { deferredResolution } from './helpers/async-test-control.ts';

test('renderer ownership is revoked synchronously and repeated drains share one cleanup barrier', async () => {
	const webContents = {};
	const owner = {};
	const events = [];
	const { promise: barrier, resolve: release } = deferredResolution();
	const cleanup = new DesktopRendererOwnershipCleanup({
		linkedVideoLocators: () => ({ revokeOwner: async () => { events.push('linked'); await barrier; } }),
		ownership: {
			revoke(value) {
				events.push(`revoke:${value === webContents}`);
				return owner;
			},
		},
		projectLibraryIpc: () => ({ revokeOwner: async () => { events.push('projects'); await barrier; } }),
		readCapabilities: { revokeOwner: async () => { events.push('reads'); await barrier; } },
		reportError: (error) => { throw error; },
		revokeCapture: async () => { events.push('capture'); await barrier; },
		revokeBlender: async () => { events.push('blender'); await barrier; },
		revokeDesktopCodecs: async () => { events.push('codecs'); await barrier; },
		revokeSoundscaperDelivery: async () => { events.push('delivery'); await barrier; },
		revokeNativeServices: async () => { events.push('native-services'); await barrier; },
		saves: { revokeOwner: async () => { events.push('saves'); await barrier; } },
	});

	const first = cleanup.drain(webContents);
	const duplicate = cleanup.drain(webContents);
	assert.equal(first, duplicate);
	assert.equal(events[0], 'revoke:true');
	assert.deepEqual(new Set(events.slice(1)), new Set([
		'capture', 'blender', 'codecs', 'delivery', 'native-services', 'linked', 'projects', 'reads', 'saves',
	]));
	release();
	assert.equal(await first, true);
});

test('a synchronous cleanup failure still invalidates later locator and file authorities immediately', async () => {
	const owner = {};
	const captureFailure = new Error('injected synchronous capture cleanup failure');
	const saveFailure = new Error('injected asynchronous save cleanup failure');
	const called = [];
	const cleanup = new DesktopRendererOwnershipCleanup({
		ownership: { revoke: () => owner },
		revokeCapture() { throw captureFailure; },
		linkedVideoLocators: () => ({ revokeOwner(value) { assert.equal(value, owner); called.push('linked'); } }),
		projectLibraryIpc: () => null,
		readCapabilities: { revokeOwner(value) { assert.equal(value, owner); called.push('reads'); } },
		saves: { async revokeOwner(value) { assert.equal(value, owner); called.push('saves'); throw saveFailure; } },
	});

	const pending = cleanup.drain({});
	const observed = assert.rejects(pending, (error) => error instanceof AggregateError
		&& error.errors.length === 2 && error.errors[0] === captureFailure && error.errors[1] === saveFailure);
	try {
		assert.deepEqual(called, ['linked', 'reads', 'saves']);
	} finally {
		await observed;
	}
});
