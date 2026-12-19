/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { localizedErrorMessage } from '../src/common/i18n/presentation-message.ts';
import { COPY } from './helpers/audio-editor-controller-harness.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

test('Nyquist reports how to supply a missing expression without publishing an edit', async context => {
	const { controller } = await controllerSession(context, { copy: { ...COPY, ...ENGLISH_COPY } });
	const before = controller.getSnapshot().history;
	for (const invoke of [controller.actions.nyquist.evaluate, controller.actions.nyquist.preview]) {
		await assert.rejects(async () => invoke({ source: '\t\n' }), error => {
			assert.ok(error instanceof TypeError);
			assert.equal(localizedErrorMessage(error)?.key, 'nyquistSourceRequired');
			assert.match(error.message, /Enter a Nyquist expression/u);
			return true;
		});
	}
	assert.deepEqual(controller.getSnapshot().history, before);
});

test('Paste Effects identifies the empty clipboard and works after Copy Effects', async context => {
	const { controller } = await controllerSession(context, { copy: { ...COPY, ...ENGLISH_COPY } });
	const before = controller.getSnapshot().history;
	assert.throws(() => controller.actions.effects.pasteStack('master'), error => {
		assert.ok(error instanceof Error);
		assert.equal(localizedErrorMessage(error)?.key, 'pasteEffectsClipboardRequired');
		assert.match(error.message, /Copy an effect stack before pasting/u);
		return true;
	});
	assert.deepEqual(controller.getSnapshot().history, before);
	controller.actions.effects.copyStack('master');
	assert.deepEqual(controller.actions.effects.pasteStack('master'), []);
});
