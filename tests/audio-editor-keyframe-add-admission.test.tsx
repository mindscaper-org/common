/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import VideoKeyframeDialog from '../src/common/editor/ui/inspector/VideoKeyframeDialog.tsx';
import { createVideoKeyframeCurve, createVideoKeyframeDialogModel, createVideoKeyframeSetCommand,
	videoKeyframeTargetKey } from '../src/common/editor/ui/video-keyframe-dialog-model.ts';
import { createFramescaperProject } from '../src/framescaper/editor-project.ts';
import { applyFramescaperProjectCommand } from '../src/framescaper/editor-project-commands.ts';
import { FRAMESCAPER_PROJECT_RUNTIME_PROFILE as PROFILE } from '../src/framescaper/editor-project-runtime-profile.ts';
import { createVideoEffectV2 } from '../src/common/editor/video-effects-v2.ts';
import { framescaperV20Options } from './helpers/framescaper-model-fixture.ts';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { deferred } from './helpers/async-test-control.ts';
import { installReactTestDom, reactProps } from './helpers/react-test-dom.ts';
import { restoreTestProperty } from './helpers/test-property-override.ts';

type Parameter = 'opacity' | 'transform.scaleX';
const targetKey = (parameterId: Parameter) => videoKeyframeTargetKey({ kind: 'composition', parameterId });

async function fixture(seeded = true, videoEffects?: readonly unknown[]) {
	const dom = installReactTestDom();
	const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
	const priorAct = globals.IS_REACT_ACT_ENVIRONMENT, priorReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
	globals.IS_REACT_ACT_ENVIRONMENT = true; Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
	const options = framescaperV20Options();
	let project = createFramescaperProject(PROFILE, videoEffects ? { ...options,
		clips: (options.clips as readonly Readonly<Record<string, unknown>>[]).map(clip => (
			clip.id === 'video-clip' ? { ...clip, videoEffects } : clip
		)),
	} : options);
	const original = project;
	const model = () => createVideoKeyframeDialogModel({ productId: 'framescaper', capability: true, project,
		snapshot: { selectedClipId: 'video-clip' } });
	if (seeded) project = applyFramescaperProjectCommand(PROFILE, project, createVideoKeyframeSetCommand(model(),
		createVideoKeyframeCurve(model(), { target: { kind: 'composition', parameterId: 'transform.scaleX' },
			start: { position: { num: 0, den: 1 }, value: 1 }, end: { position: { num: 10, den: 1 }, value: 1.2 }, segment: { kind: 'linear' } })));
	const seededProject = project;
	const root = createRoot(dom.container as unknown as Element);
	const commands: unknown[] = [];
	let gate: ReturnType<typeof deferred<void>> | null = null;
	const controller = { get project() { return project; }, actions: { edit: { commit(command: unknown): Promise<void> | undefined {
		commands.push(command); project = applyFramescaperProjectCommand(PROFILE, project, command); render();
		return gate?.promise;
	} } } };
	const render = (): void => root.render(<VideoKeyframeDialog productId="framescaper" capability controller={controller}
		snapshot={{ project, selectedClipId: 'video-clip' }} copy={ENGLISH_COPY} run={work => work()} onClose={() => undefined} />);
	const button = (label: string) => { const node = dom.container.querySelectorAll('button').find(item => item.textContent === label); assert.ok(node, label); return node; };
	const form = () => { const node = button('Add curve').closest('form'); assert.ok(node); return node; };
	await act(async () => render());
	return { dom, commands, model, button,
		target: () => dom.one('[data-video-keyframe-field="target"]'),
		select: async (id: Parameter) => act(async () => { reactProps(dom.one('[data-video-keyframe-field="target"]')).onChange({ currentTarget: { value: targetKey(id) } }); }),
		submit: async () => act(async () => { const node = form(); reactProps(node).onSubmit({ preventDefault() {}, currentTarget: node }); }),
		click: async (label: string) => act(async () => {
			const node = button(label), props = reactProps(node);
			if (typeof props.onClick === 'function') props.onClick({ currentTarget: node, detail: 1 });
			else { const owner = node.closest('form'); assert.ok(owner); reactProps(owner).onSubmit({ preventDefault() {}, currentTarget: owner }); }
		}),
		field: async (hook: string, value: string) => act(async () => { reactProps(dom.one(`[data-video-keyframe-field="${hook}"]`)).onChange({ currentTarget: { value } }); }),
		hold() { gate = deferred<void>(); },
		release: async () => act(async () => { gate?.resolve(); gate = null; }),
		restore: async (existing: boolean) => act(async () => { project = existing ? seededProject : original; render(); }),
		dispose: async () => { await act(async () => root.unmount()); globals.IS_REACT_ACT_ENVIRONMENT = priorAct;
			restoreTestProperty(globalThis, 'React', priorReact); dom.restore(); },
	};
}

test('a reopened authored target disables Add while preserving its edit and transfer controls', async () => {
	const f = await fixture();
	try {
		assert.equal(reactProps(f.target()).value, targetKey('transform.scaleX'));
		assert.equal(f.button('Add curve').hasAttribute('disabled'), true);
		assert.equal(f.target().hasAttribute('disabled'), false);
		assert.equal(f.button('Paste curve').hasAttribute('disabled'), false);
		assert.equal(f.button('Update anchor').hasAttribute('disabled'), false);
		await f.submit(); assert.deepEqual(f.commands, [], 'the form callback also declines duplicate Add');
		assert.equal(f.dom.container.querySelector('[role="alert"]'), null);
	} finally { await f.dispose(); }
});

test('an unauthored target adds a real curve and then becomes ineligible for duplicate Add', async () => {
	const f = await fixture();
	try {
		await f.select('opacity'); assert.equal(f.button('Add curve').hasAttribute('disabled'), false);
		await f.field('start-value', '.25'); await f.field('end-value', '.75'); await f.submit();
		assert.equal(f.commands.length, 1);
		assert.deepEqual(f.model().keyframes?.curves.find(curve => videoKeyframeTargetKey(curve.target) === targetKey('opacity'))?.curve.anchors.map(anchor => anchor.value), [.25, .75]);
		assert.equal(reactProps(f.target()).value, targetKey('opacity'), 'Paste keeps the deliberately selected destination');
		assert.equal(f.button('Add curve').hasAttribute('disabled'), true);
	} finally { await f.dispose(); }
});

test('a current clip with a Cube LUT can add and transfer ordinary keyframes in the mounted dialog', async () => {
	const lut = { storageKey: `lut-sha256:${'ab'.repeat(32)}`, sha256: 'ab'.repeat(32), byteLength: 84,
		size: 2, domainMin: [0, 0, 0], domainMax: [1, 1, 1] };
	const videoEffects = [createVideoEffectV2('pixelate', { id: 'pixels' }),
		createVideoEffectV2('cube-lut-profile-v1', { id: 'cube', params: { lut } })];
	const f = await fixture(false, videoEffects);
	try {
		assert.equal(f.model().operationsBlocked, false);
		const options = f.target().querySelectorAll('option').map(option => String(reactProps(option).value));
		assert.ok(options.includes(targetKey('transform.scaleX')));
		assert.ok(options.includes('["video-effect","pixels","blockSize"]'));
		assert.equal(options.includes('["video-effect","cube","lut"]'), false);
		await f.select('transform.scaleX');
		await f.field('start-value', '1'); await f.field('end-value', '.5'); await f.submit();
		await f.click('Prepare preset');
		await f.select('opacity'); await f.click('Apply preset');
		assert.equal(f.commands.length, 2);
		assert.deepEqual(f.model().keyframes?.curves.map(({ target, curve }) => ({
			target: videoKeyframeTargetKey(target), values: curve.anchors.map(({ value }) => value),
		})), [
			{ target: targetKey('opacity'), values: [1, 0.5] },
			{ target: targetKey('transform.scaleX'), values: [1, 0.5] },
		]);
		assert.deepEqual(f.model().videoEffects, videoEffects);
	} finally { await f.dispose(); }
});

test('keyframe selection rejects accessor-backed legacy effect fields without reading them', () => {
	const original = createFramescaperProject(PROFILE, framescaperV20Options());
	const effect = { id: 'pixels', type: 'pixelate', enabled: true, params: {} };
	let reads = 0;
	Object.defineProperty(effect.params, 'blockSize', { enumerable: true, get: () => { reads++; return 16; } });
	const project = { ...original, clips: original.clips.map(clip => (
		clip.id === 'video-clip' ? { ...clip, videoEffects: [effect] } : clip
	)) };
	const model = createVideoKeyframeDialogModel({ productId: 'framescaper', capability: true, project,
		snapshot: { selectedClipId: 'video-clip' } });
	assert.equal(reads, 0);
	assert.equal(model.blockReason, 'no-video-clip');
});

test('removal and authoritative restoration reconcile Add eligibility without disabling editing', async () => {
	const f = await fixture();
	try {
		await f.click('Remove curve'); assert.equal(f.button('Add curve').hasAttribute('disabled'), false);
		await f.restore(true); assert.equal(f.button('Add curve').hasAttribute('disabled'), true);
		await f.field('anchor-value', '1.5'); await f.click('Update anchor');
		assert.equal(f.model().keyframes?.curves[0]?.curve.anchors[0]?.value, 1.5);
		await f.restore(false); assert.equal(f.button('Add curve').hasAttribute('disabled'), false);
	} finally { await f.dispose(); }
});

for (const moveFocus of [false, true]) test(`completed Add ${moveFocus ? 'respects later input focus' : 'hands focus to Target after permanently disabling its submitter'}`, async () => {
	const f = await fixture(false);
	try {
		await f.select('transform.scaleX'); f.hold(); f.button('Add curve').focus(); await f.submit();
		const other = f.dom.one('[data-video-keyframe-field="end-value"]');
		if (moveFocus) other.focus(); else document.body.focus();
		await f.release();
		assert.strictEqual(document.activeElement, moveFocus ? other : f.target());
	} finally { await f.dispose(); }
});
