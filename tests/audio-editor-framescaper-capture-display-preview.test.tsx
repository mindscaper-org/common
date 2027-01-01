/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import RecordingSetupPanel from '../src/common/editor/ui/workspace/RecordingSetupPanel.tsx';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { createEditorRootDom } from './helpers/editor-root-dom.ts';
import { serviceHarness } from './helpers/framescaper-capture-session-service-fixture.ts';

test('recording setup applies a newly chosen desktop display before it can arm', async (context) => {
	const dom = await createEditorRootDom(context);
	const { createRoot } = await import('react-dom/client');
	const { createElement, act } = dom.react;
	const root = createRoot(dom.document.body.appendChild(dom.document.createElement('div')));
	const grantedDisplays: (string | null)[] = [];
	let inventory = 0;
	const { service, events } = serviceHarness({ displaySelection: {
		mode: 'source-list',
		listSources() {
			inventory += 1;
			return [
				{ token: `screen-${inventory}`, name: 'Main screen', kind: 'screen' },
				{ token: `window-${inventory}`, name: 'Slides', kind: 'window' },
			];
		},
		authorize({ sourceToken }) { grantedDisplays.push(sourceToken); },
	} });
	dom.onDispose(async () => { await service.dispose(); });
	dom.onDispose(async () => { await act(async () => { root.unmount(); }); });
	await service.initialize();
	let action: Promise<unknown> | undefined;
	const controller = { actions: { capture: service.actions } };
	const render = async () => {
		await action;
		await act(async () => {
			root.render(createElement(RecordingSetupPanel, {
				controller, snapshot: { productId: 'framescaper', project: {}, capture: service.snapshot },
				copy: ENGLISH_COPY, locale: 'en',
				run(operation) { action = Promise.resolve(operation()); return action; },
			}));
		});
	};
	const button = (label: string) => {
		const node = dom.byText('button', label);
		assert.ok(node instanceof dom.window.HTMLButtonElement);
		return node;
	};
	const click = async (label: string) => { await dom.click(button(label)); await render(); };
	const toggleRole = async (label: string) => {
		const input = dom.byText('label', label).querySelector('input');
		assert.ok(input instanceof dom.window.HTMLInputElement);
		await dom.click(input);
	};
	const chooseDisplay = async (token: string) => {
		const select = dom.element('select[aria-label="Screen or window source"]');
		assert.ok(select instanceof dom.window.HTMLSelectElement);
		await act(async () => {
			select.value = token;
			select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
		});
		await render();
	};
	await render();
	await toggleRole('Camera');
	await toggleRole('Microphone');
	await toggleRole('Screen');
	await click('Show screens and windows');
	await chooseDisplay('screen-1');
	await click('Preview sources');
	assert.deepEqual(grantedDisplays, ['screen-1']);
	assert.equal(button('Arm capture').disabled, false);

	await click('Show screens and windows');
	assert.equal(button('Arm capture').disabled, false, 'listing displays keeps the current preview usable');
	await chooseDisplay('window-2');
	assert.equal(button('Arm capture').disabled, true, 'the current preview still shows the previous display');
	await click('Update preview');
	assert.deepEqual(grantedDisplays, ['screen-1', 'window-2']);
	assert.equal(events.filter(event => event === 'lease:dispose').length, 1);
	await click('Arm capture');
	assert.equal(service.snapshot.phase, 'armed');
	dom.assertHealthy();
});
