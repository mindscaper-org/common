/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import AnalysisDialog from '../src/common/editor/ui/dialogs/AnalysisDialog.jsx';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { installReactTestDom, reactProps } from './helpers/react-test-dom.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const sampleRate = 48_000;
const frames = 4_800;
const layout = [
	{ id: 'programme', name: 'Programme', startFrame: 0 },
	{ id: 'offline', name: 'Offline', startFrame: frames },
];

async function openAnalysisProject(context: TestContext, endFrame: number) {
	const native = createNodeWebAudioEngineFactory(context);
	const { controller, store } = await controllerSession(context, { engine: native.createEngine(), engineFactory: native.createEngine });
	const project = createSoundscaperProject({ id: 'scoped-offline-analysis', sampleRate, masterChannels: 2,
		sources: layout.map(({ id, name }) => ({ id, name, storageKey: id, sampleRate, channelCount: 2, frameCount: frames })),
		clips: layout.map(({ id, startFrame }) => ({ id: `${id}-clip`, sourceId: id,
			timelineStartFrame: startFrame, durationFrames: frames, sourceDurationFrames: frames })),
		tracks: layout.map(({ id, name }) => ({ id, name, clipIds: [`${id}-clip`] })),
	});
	const programme = project.sources[0];
	assert.ok(programme?.kind === 'audio');
	const pcm = new Float32Array(frames).fill(.25);
	pcm.fill(1.25, 240, 245);
	const writer = await store.beginSourceWrite(programme.storageKey, programme);
	await writer.write([pcm, pcm]);
	await writer.commit();
	await store.saveProject(project);
	await controller.actions.project.open(project);
	controller.actions.timeline.setExactSelection(0, endFrame, { trackIds: ['programme', 'offline'] });
	assert.deepEqual(controller.getSnapshot().missingSourceIds, ['offline']);
	return controller;
}

for (const mode of ['levels', 'clipping', 'contrast'] as const) for (const includeOffline of [false, true]) {
	test(`Analyze ${mode} ${includeOffline ? 'reports missing required PCM' : 'renders when an offline clip starts at the exclusive end'}`, async context => {
		const controller = await openAnalysisProject(context, frames + Number(includeOffline));
		const dom = installReactTestDom();
		const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean; React?: typeof React };
		const priorAct = globals.IS_REACT_ACT_ENVIRONMENT, priorReact = globals.React;
		globals.IS_REACT_ACT_ENVIRONMENT = true; globals.React = React;
		const root = createRoot(dom.container as unknown as Element);
		let settled: Promise<unknown> | undefined;
		const observe = (analyze: () => Promise<unknown>) => { settled = analyze(); return settled; };
		const analysis = controller.actions.analysis;
		const port = { actions: { analysis: {
			run: () => observe(() => analysis.run('master')),
			findClipping: () => observe(() => analysis.findClipping('master')),
			contrast: (role: 'foreground' | 'background') => observe(() => analysis.contrast(role, 'master')),
		} } };
		try {
			await act(async () => root.render(<AnalysisDialog mode={mode} controller={port} snapshot={controller.getSnapshot()}
				copy={ENGLISH_COPY} fileService={{}} onClose={() => undefined} />));
			if (mode === 'contrast') {
				const foreground = dom.container.querySelectorAll('button').find(node => node.textContent === ENGLISH_COPY.captureContrastForeground);
				assert.ok(foreground && !foreground.disabled, 'the scoped capture must be available');
				await act(async () => { reactProps(foreground).onClick?.(); });
			}
			assert.ok(settled, 'the modal must start an analysis');
			await act(async () => { await settled; });
			if (includeOffline) {
				assert.equal(dom.find('[data-analysis-report]'), null);
				assert.equal(dom.one('[role="alert"]').textContent, ENGLISH_COPY.audioAnalysisFailed);
				assert.match(JSON.stringify(controller.getSnapshot().status), /localSourcesMissing/u);
			} else {
				const report = dom.one(`[data-analysis-report="${mode}"]`);
				if (mode === 'levels') assert.equal(dom.one('[data-analysis-value="peak"]').textContent, '1.9 dBFS');
				if (mode === 'clipping') assert.match(report.textContent, /0\.005.*1\.9 dBFS/u);
				if (mode === 'contrast') assert.match(report.textContent, /-11\.9 dBFS/u);
				assert.equal(dom.find('[role="alert"]'), null);
			}
		} finally {
			await act(async () => root.unmount());
			globals.IS_REACT_ACT_ENVIRONMENT = priorAct; globals.React = priorReact; dom.restore();
		}
	});
}
