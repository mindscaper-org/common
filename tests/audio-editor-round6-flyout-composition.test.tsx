/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import React, { act, useRef, useState } from 'react';

import { Flyout } from '../vendor/audacity-design-system/components/src/Flyout/Flyout.tsx';
import { installReactTestDom, type ReactTestDom } from './helpers/react-test-dom.ts';
import { enableReactActEnvironment } from './helpers/react-act-environment.ts';

interface Fixture {
	readonly dom: ReactTestDom;
	readonly listeners: Set<EventListenerOrEventListenerObject>;
	readonly closed: () => number;
	readonly key: (name: string, isComposing: boolean) => Promise<number>;
	readonly flushTimers: () => Promise<void>;
}

async function withFlyout(context: TestContext, closeOnEscape: boolean,
	run: (fixture: Fixture) => Promise<void>) {
	context.mock.timers.enable({ apis: ['setTimeout'] });
	const dom = installReactTestDom();
	Object.assign(window, { innerWidth: 1024, innerHeight: 768 });
	const owner = dom.container.ownerDocument as unknown as Document;
	const listeners = new Set<EventListenerOrEventListenerObject>();
	owner.addEventListener = (type: string, listener: EventListenerOrEventListenerObject | null) => { if (type === 'keydown' && listener) listeners.add(listener); };
	owner.removeEventListener = (type: string, listener: EventListenerOrEventListenerObject | null) => { if (type === 'keydown' && listener) listeners.delete(listener); };
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(dom.container as unknown as Element);
	const restoreActEnvironment = enableReactActEnvironment();
	let closes = 0;
	function Control() {
		const [open, setOpen] = useState(true);
		const triggerRef = useRef<HTMLButtonElement>(null);
		return <><button ref={triggerRef} data-trigger>Open</button>
			<button data-next>Panel menu</button>
			<Flyout isOpen={open} x={100} y={100} closeOnOutsideClick={false}
				closeOnEscape={closeOnEscape} triggerRef={triggerRef as React.RefObject<HTMLElement>}
				onClose={() => { closes += 1; setOpen(false); }}>
				<input type="search" defaultValue="とう" data-search />
			</Flyout></>;
	}
	try {
		await act(async () => { root.render(<Control />); });
		dom.one('[data-search]').focus();
		const flushTimers = () => act(async () => { context.mock.timers.runAll(); });
		await run({ dom, listeners, closed: () => closes, flushTimers, key: async (name, isComposing) => {
			let stopped = 0;
			const event = { key: name, isComposing, stopPropagation: () => { stopped += 1; } } as KeyboardEvent;
			await act(async () => {
				for (const listener of [...listeners]) {
					if (typeof listener === 'function') listener(event);
					else listener.handleEvent(event);
				}
			});
			return stopped;
		} });
	} finally {
		await act(async () => { root.unmount(); });
		assert.equal(listeners.size, 0);
		context.mock.timers.reset();
		restoreActEnvironment();
		dom.restore();
	}
}

test('shared flyout leaves native composing Escape with the unfinished search', async context =>
	withFlyout(context, true, async ({ dom, key, closed }) => {
		const search = dom.one('[data-search]');
		assert.equal(await key('Escape', true), 0);
		assert.equal(closed(), 0);
		assert.equal(search.isConnected, true);
		assert.equal(search.value, 'とう');
		assert.ok(search.ownerDocument.activeElement === search);
	})
);

test('shared flyout retains completed Escape, trigger focus and listener cleanup', async context =>
	withFlyout(context, true, async ({ dom, listeners, key, closed, flushTimers }) => {
		const search = dom.one('[data-search]');
		assert.equal(await key('Escape', false), 1);
		assert.equal(closed(), 1);
		assert.equal(search.isConnected, false);
		assert.equal(listeners.size, 0);
		dom.container.ownerDocument.body.focus();
		await flushTimers();
		assert.ok(dom.container.ownerDocument.activeElement === dom.one('[data-trigger]'));
	})
);

test('a closing flyout preserves focus after it moves to another control', async context =>
	withFlyout(context, true, async ({ dom, key, closed, flushTimers }) => {
		await key('Escape', false);
		assert.equal(closed(), 1);
		const next = dom.one('[data-next]');
		next.focus();
		await flushTimers();
		assert.equal(next.ownerDocument.activeElement, next);
	})
);

test('shared flyout retains unrelated keys and disabled Escape dismissal', async context => {
	await withFlyout(context, true, async ({ key, closed }) => {
		assert.equal(await key('Enter', false), 0);
		assert.equal(closed(), 0);
	});
	await withFlyout(context, false, async ({ listeners, key, closed }) => {
		assert.equal(listeners.size, 0);
		assert.equal(await key('Escape', false), 0);
		assert.equal(closed(), 0);
	});
});
