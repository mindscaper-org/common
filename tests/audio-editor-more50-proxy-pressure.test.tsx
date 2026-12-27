/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { installReactTestDom } from './helpers/react-test-dom.ts';
import { useFramescaperVideoProxyPreviewPressure } from '../src/common/editor/ui/workspace/framescaper-video-proxy-pressure.ts';
import { resolveFramescaperVideoProxyUseRetime, type FramescaperVideoProxyPressureRetime } from '../src/framescaper/editor-video-proxy-use-policy-retime.ts';

Reflect.set(globalThis, 'React', React);

test('automatic proxy demand follows physical Retina pixels and chosen preview resolution', async () => {
	const dom = installReactTestDom();
	const prior = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
	Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, value: 2 });
	const previousAct = Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
	Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(dom.container as unknown as Element);
	const reports: FramescaperVideoProxyPressureRetime[] = [];
	const canvas = { current: { clientWidth: 960, clientHeight: 540,
		getBoundingClientRect: () => ({ width: 960, height: 540 }) } as HTMLCanvasElement };
	const elements = { current: new Map<string, HTMLVideoElement>() };
	const reporter = (_source: string, pressure: FramescaperVideoProxyPressureRetime) => { reports.push(pressure); };
	const run = (operation: () => Promise<void>) => operation();
	function Probe({ previewResolution }: { previewResolution: 'full' | 'half' }) {
		useFramescaperVideoProxyPreviewPressure({ canvas, elements, reporter, run,
			entries: [{ clipId: 'clip', sourceId: 'source' }], referenceWidth: 1920, referenceHeight: 1080,
			playing: false, previewResolution });
		return null;
	}
	try {
		await act(async () => { root.render(<Probe previewResolution="full" />); });
		assert.equal(reports.at(-1)?.viewportScale, 1);
		assert.equal(resolveFramescaperVideoProxyUseRetime({ purpose: 'preview', mode: 'auto',
			originalAvailable: true, proxyTrust: 'verified', pressure: reports.at(-1) }).kind, 'original');
		await act(async () => { root.render(<Probe previewResolution="half" />); });
		assert.equal(reports.at(-1)?.viewportScale, 0.5);
	} finally {
		await act(async () => { root.unmount(); }); dom.restore();
		Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previousAct);
		if (prior) Object.defineProperty(globalThis, 'devicePixelRatio', prior); else Reflect.deleteProperty(globalThis, 'devicePixelRatio');
	}
});

test('a paused preview reports pressure for a changed clip and source whose IDs contain separators', async () => {
	const dom = installReactTestDom();
	const previousAct = Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
	Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(dom.container as unknown as Element);
	const reported: string[] = [];
	const canvas = { current: { getBoundingClientRect: () => ({ width: 960, height: 540 }) } as HTMLCanvasElement };
	const elements = { current: new Map<string, HTMLVideoElement>() };
	const run = (operation: () => Promise<void>) => operation();
	const reporter = (sourceId: string) => { reported.push(sourceId); };
	function Probe({ clipId, sourceId }: Readonly<{ clipId: string; sourceId: string }>) {
		useFramescaperVideoProxyPreviewPressure({ canvas, elements, reporter, run,
			entries: [{ clipId, sourceId }], referenceWidth: 1920, referenceHeight: 1080, playing: false });
		return null;
	}
	try {
		await act(async () => { root.render(<Probe clipId="camera:main" sourceId="video" />); });
		await act(async () => { root.render(<Probe clipId="camera" sourceId="main:video" />); });
		assert.deepEqual(reported, ['video', 'main:video']);
	} finally {
		await act(async () => { root.unmount(); }); dom.restore();
		Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previousAct);
	}
});

test('proxy pressure does not measure or observe a preview without a reporter or visible video', async () => {
	const dom = installReactTestDom();
	const previousAct = Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
	const priorObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
	Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
	let observers = 0;
	let disconnected = 0;
	Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: class {
		constructor() { observers += 1; }
		observe() {}
		disconnect() { disconnected += 1; }
	} });
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(dom.container as unknown as Element);
	let measurements = 0;
	const canvas = { current: { getBoundingClientRect: () => { measurements += 1; return { width: 960, height: 540 }; } } as HTMLCanvasElement };
	const elements = { current: new Map<string, HTMLVideoElement>() };
	const run = (operation: () => Promise<void>) => operation();
	const reporter = () => undefined;
	const video = [{ clipId: 'clip', sourceId: 'source' }];
	function Probe({ enabled, visible }: Readonly<{ enabled: boolean; visible: boolean }>) {
		useFramescaperVideoProxyPreviewPressure({ canvas, elements, reporter: enabled ? reporter : null, run,
			entries: visible ? video : [], referenceWidth: 1920, referenceHeight: 1080, playing: true });
		return null;
	}
	try {
		await act(async () => { root.render(<Probe enabled={false} visible />); });
		await act(async () => { root.render(<Probe enabled visible={false} />); });
		assert.deepEqual([measurements, observers], [0, 0]);
		await act(async () => { root.render(<Probe enabled visible />); });
		assert.deepEqual([measurements, observers], [1, 1]);
		await act(async () => { root.render(<Probe enabled visible={false} />); });
		assert.deepEqual([measurements, observers, disconnected], [1, 1, 1]);
	} finally {
		await act(async () => { root.unmount(); }); dom.restore();
		Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previousAct);
		if (priorObserver) Object.defineProperty(globalThis, 'ResizeObserver', priorObserver);
		else Reflect.deleteProperty(globalThis, 'ResizeObserver');
	}
});
