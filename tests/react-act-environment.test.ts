/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { captureReactActEnvironment, enableReactActEnvironment } from './helpers/react-act-environment.ts';

test('enabling and restoring React act preserves the value of an absent flag', () => {
	const globals: { IS_REACT_ACT_ENVIRONMENT?: boolean } = {};
	const restore = enableReactActEnvironment(globals);
	assert.equal(globals.IS_REACT_ACT_ENVIRONMENT, true);
	restore();
	assert.deepEqual(globals, { IS_REACT_ACT_ENVIRONMENT: undefined });
});

test('capturing React act reads before enabling and restores through an inherited setter', () => {
	const trace: Array<string | boolean | undefined> = [];
	let stored: boolean | undefined = false;
	const prototype = {
		get IS_REACT_ACT_ENVIRONMENT() {
			trace.push('get');
			return stored;
		},
		set IS_REACT_ACT_ENVIRONMENT(value: boolean | undefined) {
			trace.push(value);
			stored = value;
		},
	};
	const globals = Object.create(prototype) as typeof prototype;
	const environment = captureReactActEnvironment(globals);
	assert.deepEqual(trace, ['get']);
	environment.enable();
	assert.equal(stored, true);
	environment.restore();
	assert.deepEqual(trace, ['get', true, false]);
	assert.equal(Object.hasOwn(globals, 'IS_REACT_ACT_ENVIRONMENT'), false);
});

test('nested React act scopes restore through an exception and respect write failures', () => {
	const globals = { IS_REACT_ACT_ENVIRONMENT: false };
	const restore = enableReactActEnvironment(globals);
	const failure = new Error('test callback failed');
	try {
		assert.throws(() => {
			const restoreNested = enableReactActEnvironment(globals);
			try {
				throw failure;
			} finally {
				restoreNested();
			}
		}, (error: unknown) => error === failure);
		assert.equal(globals.IS_REACT_ACT_ENVIRONMENT, true);
	} finally {
		restore();
	}
	assert.equal(globals.IS_REACT_ACT_ENVIRONMENT, false);
	assert.throws(() => enableReactActEnvironment(Object.freeze(globals)), TypeError);
});
