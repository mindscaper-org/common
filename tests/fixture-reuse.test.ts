/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createReadyEditorControllerLifetime } from './helpers/editor-controller-lifetime-fixture.ts';
import { createReactTestRoot } from './helpers/react-test-dom.ts';

test('the mounted React fixture installs its document before it creates the root', () => {
	const previous = globalThis.document;
	const sentinel = {};
	let received: Element | undefined;
	const { dom, root } = createReactTestRoot(container => {
		received = container;
		assert.equal(container.ownerDocument, globalThis.document);
		assert.notEqual(globalThis.document, previous);
		return sentinel;
	});
	try {
		assert.equal(root, sentinel);
		assert.equal(received, dom.container);
	} finally {
		dom.restore();
	}
	assert.equal(globalThis.document, previous);
});

test('each controller fixture starts ready with its own lifetime', () => {
	const first = createReadyEditorControllerLifetime();
	const second = createReadyEditorControllerLifetime();
	assert.equal(first.phase, 'ready');
	assert.equal(second.phase, 'ready');
	assert.equal(first.beginDisposal(), true);
	first.finishDisposal();
	assert.equal(first.phase, 'disposed');
	assert.equal(first.signal.aborted, true);
	assert.equal(second.phase, 'ready');
	assert.equal(second.signal.aborted, false);
});
