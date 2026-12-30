/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import React, { act } from 'react';

import GeneratorDialog from '../src/common/editor/ui/dialogs/GeneratorDialog.jsx';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { installReactTestDom, reactProps, type ReactTestElement } from './helpers/react-test-dom.ts';
import { captureTestProperty } from './helpers/test-property-override.ts';
import { deferredResolution as deferred } from './helpers/async-test-control.ts';
import { captureReactActEnvironment } from './helpers/react-act-environment.ts';

test('a pending generator admits only one Generate activation', async () => {
	const dom = installReactTestDom();
	const actEnvironment = captureReactActEnvironment();
	const restoreReact = captureTestProperty(globalThis, 'React');
	actEnvironment.enable();
	Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(dom.container as unknown as Element);
	const generation = deferred<void>();
	const generatedTypes: string[] = [];
	let closes = 0;
	try {
		await act(async () => root.render(<GeneratorDialog
			type="silence"
			controller={{ actions: { generators: { generate: (type: string) => {
				generatedTypes.push(type);
				return generation.promise;
			} } } }}
			copy={ENGLISH_COPY}
			locale="en"
			run={(operation: () => unknown) => operation()}
			onClose={() => { closes += 1; }}
		/>));
		const generate = buttonWithText(dom.container, ENGLISH_COPY.generate);
		await act(async () => {
			reactProps(generate).onClick();
			reactProps(generate).onClick();
			await Promise.resolve();
		});
		assert.deepEqual(generatedTypes, ['silence']);
		assert.equal(reactProps(buttonWithText(dom.container, ENGLISH_COPY.generate)).disabled, true);
		await act(async () => {
			generation.resolve();
			await generation.promise;
		});
		assert.equal(closes, 1);
	} finally {
		generation.resolve();
		await act(async () => root.unmount());
		actEnvironment.restore();
		restoreReact();
		dom.restore();
	}
});

function buttonWithText(root: ReactTestElement, label: string) {
	const button = root.querySelectorAll('button').find((candidate) => candidate.textContent?.trim() === label);
	assert.ok(button, `Missing button ${label}.`);
	return button;
}
