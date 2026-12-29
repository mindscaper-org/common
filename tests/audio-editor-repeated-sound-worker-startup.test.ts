/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { findRepeatedSoundInWorker } from '../src/common/editor/repeated-sound-worker-client.ts';
import RepeatedSoundDialog from '../src/common/editor/ui/dialogs/RepeatedSoundDialog.tsx';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { installReactTestDom, reactProps } from './helpers/react-test-dom.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { installNodeEditorWorkers } from './helpers/node-editor-workers.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const sampleRate = 48_000;

function observeWorkerStarts(context: TestContext, beforeStart: (attempt: number) => void = () => undefined): () => number {
	installNodeEditorWorkers(context);
	const NativeWorker = globalThis.Worker;
	let starts = 0;
	globalThis.Worker = class extends NativeWorker {
		constructor(entry: string | URL, options?: WorkerOptions) {
			if (options?.name === 'find-repeated-sound') beforeStart(++starts);
			super(entry, options);
		}
	};
	return () => starts;
}

test('stock Find Repeated Sound recovers a transient startup failure with its own rendered PCM and shipping worker', async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const { controller, store } = await controllerSession(context, { engine: native.createEngine(), engineFactory: native.createEngine });
	const project = createSoundscaperProject({ id: 'repeated-sound-worker-proof', sampleRate, masterChannels: 1,
		sources: [{ id: 'programme', name: 'Programme', storageKey: 'programme', sampleRate, channelCount: 1, frameCount: 48_000 }],
		clips: [{ id: 'programme-clip', sourceId: 'programme', timelineStartFrame: 0, durationFrames: 48_000, sourceDurationFrames: 48_000 }],
		tracks: [{ id: 'programme', name: 'Programme', clipIds: ['programme-clip'] }],
	});
	const source = project.sources[0];
	assert.ok(source?.kind === 'audio');
	const pattern = createFixtureSamples(1920, (i) => Math.sin(i * i) * .3);
	const pcm = new Float32Array(48_000);
	pcm.set(pattern, 4_800); pcm.set(pattern, 24_000);
	const writer = await store.beginSourceWrite(source.storageKey, source);
	await writer.write([pcm]); await writer.commit(); await store.saveProject(project);
	await controller.actions.project.open(project);
	controller.actions.timeline.setExactSelection(4_800, 6_720, { trackIds: ['programme'] });
	const dom = installReactTestDom();
	const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean; React?: typeof React };
	const priorAct = globals.IS_REACT_ACT_ENVIRONMENT, priorReact = globals.React;
	globals.IS_REACT_ACT_ENVIRONMENT = true; globals.React = React;
	const root = createRoot(dom.container as unknown as Element);
	let settled: Promise<unknown> | undefined;
	let closeCalls = 0;
	const starts = observeWorkerStarts(context, attempt => {
		if (attempt === 1) throw new DOMException('The search worker did not load.', 'NetworkError');
	});
	try {
		const port = { actions: { analysis: { findRepeatedSound: (...args: Parameters<typeof controller.actions.analysis.findRepeatedSound>) => {
			settled = controller.actions.analysis.findRepeatedSound(...args); return settled;
		} } } };
		await act(async () => root.render(React.createElement(RepeatedSoundDialog, {
			controller: port, snapshot: controller.getSnapshot(), copy: ENGLISH_COPY, onClose: () => { closeCalls++; },
		})));
		const form = dom.one('[id="find-repeated-sound-form"]');
		await act(async () => { reactProps(form).onSubmit?.({ preventDefault() {} }); });
		assert.ok(settled);
		await act(async () => { await settled; });
		assert.equal(starts(), 2);
		assert.equal(closeCalls, 1);
		assert.equal(dom.find('[role="alert"]'), null);
		const labels = controller.project?.tracks.find(track => track.type === 'label');
		assert.ok(labels?.type === 'label');
		assert.deepEqual(labels.labels.map(label => [label.startFrame, label.endFrame]), [[4800, 6720], [24_000, 25_920]]);
	} finally {
		await act(async () => root.unmount());
		globals.IS_REACT_ACT_ENVIRONMENT = priorAct; globals.React = priorReact; dom.restore();
	}
});

test('a persistent constructor refusal retains the actual failure after two attempts without moving a long search onto the UI thread', async context => {
	const failure = new DOMException('The search worker is unavailable.', 'NetworkError');
	const starts = observeWorkerStarts(context, () => { throw failure; });
	const channels = [new Float32Array(sampleRate * 15)];
	await assert.rejects(findRepeatedSoundInWorker([Float32Array.of(1, -1)], channels, .99, new AbortController().signal), failure);
	assert.equal(starts(), 2);
});

test('a DSP rejection from a started worker keeps its reason without retrying', async context => {
	const starts = observeWorkerStarts(context);
	const source = [Float32Array.of(.25, -.25, .5, -.5)];
	await assert.rejects(findRepeatedSoundInWorker([new Float32Array(2)], source, .99, new AbortController().signal),
		{ name: 'RangeError', message: /silent or constant/u });
	assert.equal(starts(), 1);
});

for (const cancelAt of [1, 2]) {
	test(`cancellation during constructor attempt ${cancelAt} prevents another worker from starting`, async context => {
		const cancellation = new AbortController();
		const cancelled = new DOMException('Cancelled search.', 'AbortError');
		const starts = observeWorkerStarts(context, attempt => {
			if (cancelAt === attempt) cancellation.abort(cancelled);
			throw new DOMException('The search worker did not load.', 'NetworkError');
		});
		await assert.rejects(findRepeatedSoundInWorker([Float32Array.of(1, -1)], [Float32Array.of(1, -1)], .99, cancellation.signal), cancelled);
		assert.equal(starts(), cancelAt);
	});
}

test('a constructor AbortError is reported as cancellation without starting a replacement', async context => {
	const cancelled = new DOMException('Cancelled search.', 'AbortError');
	const starts = observeWorkerStarts(context, () => { throw cancelled; });
	await assert.rejects(findRepeatedSoundInWorker([Float32Array.of(1, -1)], [Float32Array.of(1, -1)], .99, new AbortController().signal), cancelled);
	assert.equal(starts(), 1);
});
