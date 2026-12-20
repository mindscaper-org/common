/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import React, { act } from 'react';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import type { SesxBrowserMediaDecision, SesxBrowserMediaRequest } from '../src/common/editor/sesx-format.ts';
import SesxBrowserMediaDialog from '../src/common/editor/ui/workspace/SesxBrowserMediaDialog.tsx';
import { useSesxBrowserMediaDecision } from '../src/common/editor/ui/workspace/useSesxBrowserMediaDecision.ts';
import { installReactTestDom, reactProps } from './helpers/react-test-dom.ts';

async function dialogFixture(context: TestContext) {
	const dom = installReactTestDom();
	const priorAct = Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
	Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(dom.container as unknown as Element);
	let projectSession = 'existing:1';
	let runtime!: ReturnType<typeof useSesxBrowserMediaDecision>;
	let readProjectSession = () => projectSession;
	function Harness() {
		runtime = useSesxBrowserMediaDecision(readProjectSession);
		const { prompt, settle } = runtime;
		return prompt ? <SesxBrowserMediaDialog copy={ENGLISH_COPY} prompt={prompt}
			onClose={() => settle(prompt, { kind: 'cancel' })} onSettle={decision => settle(prompt, decision)} /> : null;
	}
	await act(async () => root.render(<Harness />));
	context.after(async () => {
		try { await act(async () => root.unmount()); }
		finally { Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', priorAct); dom.restore(); }
	});
	return {
		dom,
		get runtime() { return runtime; },
		async request(value: SesxBrowserMediaRequest) {
			let decision!: Promise<SesxBrowserMediaDecision>;
			await act(async () => { decision = runtime.request(value); });
			return { decision };
		},
		async activate(next: string) {
			projectSession = next;
			await act(async () => root.render(<Harness />));
		},
		async rebind() {
			readProjectSession = () => projectSession;
			await act(async () => root.render(<Harness />));
		},
		setIdentityWithoutRender(next: string) { projectSession = next; },
		async openOffline() {
			const { onClick } = reactProps(dom.one('[data-sesx-open-offline]'));
			assert.equal(typeof onClick, 'function');
			await act(async () => { (onClick as () => void)(); });
		},
	};
}

const sessionRequest = (signal: AbortSignal = new AbortController().signal): SesxBrowserMediaRequest => ({
	fileName: 'Session.sesx', missingNames: ['Audio/Voice.wav'], signal,
});

test('Audition media choice stays open after an empty picker and returns only explicit audio files', async context => {
	const fixture = await dialogFixture(context);
	const { decision } = await fixture.request(sessionRequest());
	assert.match(fixture.dom.one('[data-sesx-media-dialog]').textContent, /Audio\/Voice\.wav/u);
	const input = fixture.dom.one('[data-sesx-audio-file-input]');
	const pick = reactProps(input).onChange as (event: unknown) => void;
	await act(async () => pick({ currentTarget: { files: [], value: '' } }));
	assert.ok(fixture.dom.find('[data-sesx-media-dialog]'));
	const file = new File(['audio'], 'Voice.wav');
	await act(async () => pick({ currentTarget: { files: [file], value: 'Voice.wav' } }));
	assert.deepEqual(await decision, { kind: 'files', files: [file] });
	assert.equal(fixture.dom.find('[data-sesx-media-dialog]'), null);
});

test('Audition Offline is explicit and an older prompt cannot settle a new choice', async context => {
	const fixture = await dialogFixture(context);
	const { decision: previous } = await fixture.request(sessionRequest());
	const old = fixture.runtime.prompt;
	const { decision } = await fixture.request(sessionRequest());
	assert.deepEqual(await previous, { kind: 'cancel' });
	let settled = true;
	await act(async () => { settled = fixture.runtime.settle(old, { kind: 'offline' }); });
	assert.equal(settled, false);
	await fixture.openOffline();
	assert.deepEqual(await decision, { kind: 'offline' });
});

test('Audition media choice retires on abort and on a same-ID project reopening before React renders', async context => {
	const fixture = await dialogFixture(context);
	const abort = new AbortController();
	const { decision: aborted } = await fixture.request(sessionRequest(abort.signal));
	await act(async () => { abort.abort(); });
	assert.deepEqual(await aborted, { kind: 'cancel' });
	assert.equal(fixture.dom.find('[data-sesx-media-dialog]'), null);
	const { decision } = await fixture.request(sessionRequest());
	fixture.setIdentityWithoutRender('existing:2');
	await fixture.openOffline();
	assert.deepEqual(await decision, { kind: 'cancel' });
	const { decision: changed } = await fixture.request(sessionRequest());
	await fixture.activate('other:1');
	assert.deepEqual(await changed, { kind: 'cancel' });
	assert.equal(fixture.dom.find('[data-sesx-media-dialog]'), null);
});


test('rebinding the workspace owner clears its old Audition media dialog', async context => {
	const fixture = await dialogFixture(context);
	const { decision } = await fixture.request(sessionRequest());
	await fixture.rebind();
	assert.deepEqual(await decision, { kind: 'cancel' });
	assert.equal(fixture.dom.find('[data-sesx-media-dialog]'), null);
});
