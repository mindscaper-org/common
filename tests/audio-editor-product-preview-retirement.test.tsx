/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { useVideoPreviewRenderLifetime } from '../src/common/editor/ui/workspace/use-video-preview-render-lifetime.ts';
import { useProductVideoVisualPreviewSession } from '../src/common/editor/ui/workspace/use-product-video-visual-preview-session.ts';
import { bindProductVideoVisualPreviewRuntime, createProductVideoVisualPreviewRuntime, type ProductVideoVisualPreviewSession } from '../src/common/editor/ui/workspace/product-video-visual-preview-runtime.ts';
import { mountPhotoImportUi } from './helpers/photo-import-options-react-fixture.tsx';
import { deferred, settle } from './helpers/async-test-control.ts';

const frame = { layers: [], adjustments: [], activeFreezeNodeIds: [], availablePresetIds: [],
	ledger: { requestedNodeIds: [], consumedNodeIds: [], omittedNodeIds: [] } };
const session = (close: () => Promise<void>): ProductVideoVisualPreviewSession => ({ resolve: () => frame, resolveTransitionWeight: () => null, dispose() {}, close });

test('the actual preview hook joins old native frame retirement before the replacement factory and unmount closes the replacement', async () => {
	const owner = {}, held = deferred<void>(); let project = { revision: 1 }, calls = 0, closes = 0;
	bindProductVideoVisualPreviewRuntime(owner, createProductVideoVisualPreviewRuntime(async () => {
		calls++; return session(() => { closes++; return calls === 1 ? held.promise : Promise.resolve(); });
	}));
	function View() { const value = useProductVideoVisualPreviewSession({ owner, project, width: 2, height: 2, requestFrame() {} });
		return <output>{String(value.state.pending)}</output>; }
	const mounted = await mountPhotoImportUi(() => <View />);
	try {
		assert.equal(calls, 1); project = { revision: 2 }; await mounted.render(); await act(async () => { await settle(); });
		assert.equal(closes, 1); assert.equal(calls, 1);
		held.resolve(); await act(async () => { await settle(); }); assert.equal(calls, 2);
	} finally { held.resolve(); await mounted.dispose(); await settle(); }
	assert.equal(closes, 2);
});

test('a held old factory cannot publish or overlap a replacement and its late native cleanup is joined', async () => {
	const owner = {}, factory = deferred<ProductVideoVisualPreviewSession>(), held = deferred<void>();
	let project = { revision: 1 }, calls = 0, closes = 0;
	bindProductVideoVisualPreviewRuntime(owner, createProductVideoVisualPreviewRuntime(async () => {
		calls++; return calls === 1 ? factory.promise : session(async () => { closes++; });
	}));
	function View() { useProductVideoVisualPreviewSession({ owner, project, width: 2, height: 2, requestFrame() {} }); return <output />; }
	const mounted = await mountPhotoImportUi(() => <View />);
	try {
		project = { revision: 2 }; await mounted.render();
		factory.resolve(session(() => { closes++; return held.promise; })); await act(async () => { await settle(); });
		assert.equal(closes, 1); assert.equal(calls, 1); held.resolve(); await act(async () => { await settle(); }); assert.equal(calls, 2);
	} finally { factory.resolve(session(async () => undefined)); held.resolve(); await mounted.dispose(); await settle(); }
});

test('an opaque failed old target retirement blocks later hook factories without inspecting the reason', async () => {
	const owner = {}; let project = { revision: 1 }, calls = 0, traps = 0;
	const reason = new Proxy({}, { get() { traps++; throw Error('get'); }, getPrototypeOf() { traps++; throw Error('prototype'); },
		getOwnPropertyDescriptor() { traps++; throw Error('descriptor'); } });
	bindProductVideoVisualPreviewRuntime(owner, createProductVideoVisualPreviewRuntime(async () => { calls++; return session(() => Promise.reject(reason)); }));
	function View() { const value = useProductVideoVisualPreviewSession({ owner, project, width: 2, height: 2, requestFrame() {}, failureMessage: 'Preview unavailable' });
		return <output>{value.state.error}</output>; }
	const mounted = await mountPhotoImportUi(() => <View />);
	try {
		project = { revision: 2 }; await mounted.render(); await act(async () => { await settle(); });
		assert.equal(calls, 1); assert.equal(traps, 0); assert.equal(mounted.dom.one('output').textContent, 'Preview unavailable');
		project = { revision: 3 }; await mounted.render(); await act(async () => { await settle(); }); assert.equal(calls, 1);
	} finally { await mounted.dispose(); await settle(); }
});

test('native preview can draw after a new programme effect session fails to open', async () => {
	const owner = {};
	const opening = deferred<ProductVideoVisualPreviewSession>();
	let project = { revision: 1 };
	let factories = 0;
	let nativeDraws = 0;
	const canvasRef = { current: {} as HTMLCanvasElement };
	const compositorRef = { current: null as { dispose(): void } | null };
	const create = () => ({ dispose() {} });
	let render!: ReturnType<typeof useVideoPreviewRenderLifetime<{ dispose(): void }>>;
	const requestFrame = () => { if (render.mayRender()) nativeDraws++; };
	let retireVisualSession = () => Promise.resolve();
	const joinSession = () => retireVisualSession();
	bindProductVideoVisualPreviewRuntime(owner, createProductVideoVisualPreviewRuntime(async () => {
		return ++factories === 1 ? session(async () => undefined) : opening.promise;
	}));
	function View() {
		render = useVideoPreviewRenderLifetime({ canvasRef, compositorRef, create, joinSession, requestFrame,
			onReady() {}, onFailure() {}, onContextLost() {}, onRetire() {} });
		const visual = useProductVideoVisualPreviewSession({ owner, project, width: 2, height: 2, requestFrame,
			beforeReplace: render.beforeReplace, afterReplace: render.afterReplace, failureMessage: 'Preview unavailable' });
		retireVisualSession = visual.retireAndJoin;
		return <output>{visual.state.error}</output>;
	}
	const mounted = await mountPhotoImportUi(() => <View />);
	try {
		assert.ok(nativeDraws > 0);
		project = { revision: 2 };
		await mounted.render();
		await act(async () => { await settle(); });
		assert.equal(factories, 2);
		assert.equal(render.mayRender(), false);
		const priorDraws = nativeDraws;
		opening.reject(new Error('The preview could not read the selected effect resource.'));
		await act(async () => { await settle(); });
		assert.equal(mounted.dom.one('output').textContent, 'Preview unavailable');
		assert.equal(render.mayRender(), true);
		assert.ok(nativeDraws > priorDraws);
	} finally { opening.resolve(session(async () => undefined)); await mounted.dispose(); await settle(); }
});
