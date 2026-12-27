/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import ProjectBinPanel from '../src/common/editor/ui/workspace/ProjectBinPanel.jsx';
import { deferred, waitFor } from './helpers/async-test-control.ts';
import { installReactTestDom, reactProps } from './helpers/react-test-dom.ts';

const FIRST_CHOICE = { file: new File(['first'], 'first.mp4'), locatorId: 'first', locatorRevision: 'rev-1' };
const SECOND_CHOICE = { file: new File(['second'], 'second.mp4'), locatorId: 'second', locatorRevision: 'rev-2' };

async function withRelinkPanel(exercise: (fixture: {
	startChoice(): Promise<{ finish(choice: typeof FIRST_CHOICE): Promise<void> }>;
	confirm(): Promise<void>;
	cancel(): Promise<void>;
	retireTarget(change: 'revision' | 'activation'): void;
	released: string[];
	relinked: string[];
}) => Promise<void>, { kind = 'video', releaseSucceeds = true }: { kind?: 'video' | 'audio'; releaseSucceeds?: boolean } = {}) {
	const dom = installReactTestDom();
	const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean; React?: typeof React };
	const previousReact = globals.React;
	const previousAct = globals.IS_REACT_ACT_ENVIRONMENT;
	globals.React = React;
	globals.IS_REACT_ACT_ENVIRONMENT = true;
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(dom.container as unknown as Element);
	const clip = { id: 'clip', kind, sourceId: 'source', title: 'Recording', durationFrames: 8,
		sourceDurationFrames: 8, sourceStartFrame: 0 };
	let project = { id: 'project', revision: 1, sampleRate: 48_000, tracks: [], clips: [],
		sources: [{ id: 'source', kind, frameCount: 8, sampleRate: 48_000, channelCount: 1 }], projectBin: { clips: [clip] } };
	let generation = 1;
	const released: string[] = [];
	const relinked: string[] = [];
	const pending: ReturnType<typeof deferred<typeof FIRST_CHOICE>>[] = [];
	const canRelink = async () => true;
	const classify = async () => 'changed-content';
	const relink = async (_clipId: string, _file: File, locator: { locatorId: string }) => {
		relinked.push(locator.locatorId);
		return clip.id;
	};
	const controller = { getSnapshot: () => ({ project }), captureProjectGeneration: () => ({ projectId: project.id, generation }), actions: { project: {}, projectBin: {
		getVisualData: () => null, instanceCount: () => 0,
		canRelinkLinkedVideo: canRelink, canRelinkLinkedAudio: canRelink,
		classifyLinkedVideoRelink: classify, classifyLinkedAudioRelink: classify,
		relinkLinkedVideo: relink, relinkLinkedAudio: relink,
	} } };
	const choose = () => { const choice = deferred<typeof FIRST_CHOICE>(); pending.push(choice); return choice.promise; };
	const release = async (locator: { locatorId: string }) => { released.push(locator.locatorId); return releaseSucceeds; };
	const fileService = {
		linkedAudioOriginalsAvailable: kind === 'audio', linkedVideoOriginalsAvailable: kind === 'video',
		chooseLinkedVideoOriginal: choose, chooseLinkedAudioOriginal: choose,
		releaseLinkedVideoOriginal: release, releaseLinkedAudioOriginal: release,
	};
	let operation: Promise<unknown> = Promise.resolve();
	const run = (callback: () => unknown) => { operation = Promise.resolve(callback()); void operation.catch(() => undefined); };
	async function clickChoice(label: string) {
		const actions = dom.one('[data-project-bin-choice-actions]');
		const button = actions.querySelectorAll('button').find(candidate => candidate.textContent === label);
		assert.ok(button, `A changed-content confirmation offers ${label}`);
		await act(async () => { reactProps(button).onClick?.({}); await operation.catch(() => undefined); });
		await operation;
	}
	try {
		await act(async () => root.render(<div id="kw-audio-editor-design-system">
			<div data-editor-overlay-layer /><ProjectBinPanel controller={controller} snapshot={{ project, missingSourceIds: [] }}
				copy={ENGLISH_COPY} locale="en" fileService={fileService} run={run} blocked={false} /></div>));
		const input = dom.one('[data-project-bin-input]');
		const closest = input.closest.bind(input);
		Object.defineProperty(input, 'closest', { configurable: true, value: (selector: string) => (
			selector === '#kw-audio-editor-design-system' ? dom.one('[id="kw-audio-editor-design-system"]') : closest(selector)
		) });
		await exercise({
			released,
			relinked,
			retireTarget(change) {
				if (change === 'revision') project = { ...project, revision: project.revision + 1 };
				else generation += 1;
			},
			async startChoice() {
				const overflow = dom.one('.kw-audio-editor__project-bin-overflow');
				await act(async () => { reactProps(overflow).onClick?.({ currentTarget: overflow }); });
				const relink = dom.container.querySelectorAll('[role="menuitem"]').find(item => item.textContent === ENGLISH_COPY.projectBinRelink);
				assert.ok(relink, 'Project Bin Relink is available');
				const index = pending.length;
				await act(async () => {
					reactProps(relink).onClick?.({ currentTarget: relink, stopPropagation() {} });
					await waitFor(() => pending.length > index, 'linked-video picker');
				});
				const started = operation;
				return { async finish(choice) { await act(async () => { pending[index]!.resolve(choice); await started; }); } };
			},
			confirm: () => clickChoice(ENGLISH_COPY.projectBinRelinkChangedReplace),
			cancel: () => clickChoice(ENGLISH_COPY.projectBinRelinkChangedCancel),
		});
	} finally {
		await act(async () => root.unmount());
		globals.IS_REACT_ACT_ENVIRONMENT = previousAct;
		if (previousReact === undefined) Reflect.deleteProperty(globals, 'React');
		else globals.React = previousReact;
		dom.restore();
	}
}

test('a replaced Project Bin confirmation releases its original chosen locator', async () => {
	await withRelinkPanel(async ({ startChoice, released, relinked, confirm }) => {
		const first = await startChoice();
		await first.finish(FIRST_CHOICE);
		const second = await startChoice();
		await second.finish(SECOND_CHOICE);
		assert.deepEqual(released, ['first']);
		await confirm();
		assert.deepEqual(relinked, ['second']);
		assert.deepEqual(released, ['first']);
	});
});

test('a late Project Bin chooser cannot replace a newer confirmation', async () => {
	await withRelinkPanel(async ({ startChoice, released, relinked, confirm }) => {
		const first = await startChoice();
		const second = await startChoice();
		await second.finish(SECOND_CHOICE);
		await first.finish(FIRST_CHOICE);
		assert.deepEqual(released, ['first']);
		await confirm();
		assert.deepEqual(relinked, ['second']);
	});
});

for (const change of ['revision', 'activation'] as const) {
	test(`Project Bin confirmation rechecks ${change} before the mounted snapshot catches up`, async () => {
		await withRelinkPanel(async ({ startChoice, retireTarget, released, relinked, confirm }) => {
			const request = await startChoice();
			await request.finish(FIRST_CHOICE);
			retireTarget(change);
			await assert.rejects(confirm(), { name: 'AbortError' });
			assert.deepEqual(relinked, []);
			assert.deepEqual(released, ['first']);
		});
	});
}

test('cancelling a Project Bin audio confirmation reports a refused locator release', async () => {
	await withRelinkPanel(async ({ startChoice, cancel, released, relinked }) => {
		const request = await startChoice();
		await request.finish(FIRST_CHOICE);
		await assert.rejects(cancel(), /locator was not released/u);
		assert.deepEqual(relinked, []);
		assert.deepEqual(released, ['first']);
	}, { kind: 'audio', releaseSucceeds: false });
});
