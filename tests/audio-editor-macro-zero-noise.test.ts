/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import { createEffectMacroApplicationMenu } from '../src/common/editor/ui/macro-application-menu.ts';
import { createMemoryEngine } from './helpers/audio-editor-controller-harness.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { audioBuffer, storedChannel } from './helpers/audio-editor-multitrack-selection-harness.js';
import { clipboardDocument, clipboardProject } from './helpers/clipboard-source-custody.ts';

const frames = 4800;
const type = 'audacity-noise-reduction';

for (const { output, frequencyRange } of [
	{ output: 'reduce', frequencyRange: null },
	{ output: 'residue', frequencyRange: null },
	{ output: 'residue', frequencyRange: { minimumFrequency: 300, maximumFrequency: 600 } },
] as const) {
	test(`0 dB Noise Reduction ${output} matches ordinary Apply without a profile${frequencyRange ? ' in a spectral selection' : ''}`, async context => {
		type Options = NonNullable<Parameters<typeof controllerSession>[1]>;
		type Render = (_project: unknown, range: { startFrame: number; endFrame: number }) => Promise<ReturnType<typeof audioBuffer>>;
		let pcm: Float32Array = new Float32Array(0);
		let releaseWriteLock = (): void => {};
		const lost = new Promise<void>(resolve => { releaseWriteLock = resolve; });
		let readOnly = false;
		const options: Options & { renderSnapshot: Render } = {
			engine: createMemoryEngine() as unknown as Options['engine'],
			acquireProjectLock: async projectId => ({
				projectId, readOnly, method: 'test', retryAt: Date.now() + 60_000,
				...(readOnly ? {} : { lost }), release() {},
			}),
			renderSnapshot: async (_project, range) => audioBuffer([pcm.slice(range.startFrame, range.endFrame)], 48000),
		};
		const { controller, store } = await controllerSession(context, options);
		context.after(releaseWriteLock);
		await controller.actions.generators.generate('tone', { amplitude: .4, durationSeconds: .2, frequency: 440 });
		const original = clipboardProject(controller.project).clips[0];
		const selectedTrackId = controller.getSnapshot().selectedTrackId;
		assert.ok(original?.kind === 'audio' && selectedTrackId);
		const trackId: string = selectedTrackId;
		pcm = await storedChannel(store, original.sourceId, 0);
		selectRange();
		const request = { type, params: { reductionDb: 0, output } };
		const draft = controller.actions.macros.library.save({ name: 'Zero reduction', effects: [request] });
		assert.ok(draft);
		assert.equal(controller.getSnapshot().effects.noiseProfileReady, false);
		const menu = createEffectMacroApplicationMenu([draft], { label: 'Macros', editBlocked: false }, {
			run: ({ effects, name }) => {
				assert.equal(effects, draft.effects);
				return controller.actions.macros.run({ name, effects: draft.effects });
			},
		});
		await controller.actions.preferences.update({ editing: { applyEffectsToAllAudio: false } });
		controller.actions.timeline.selectNoTracks();
		controller.actions.timeline.setSelection(0, 0, { trackIds: [], clipIds: [] });
		const unselected = clipboardDocument(clipboardProject(controller.project));
		await assert.rejects(controller.actions.macros.run({ name: 'Unselected', effects: [request] }), /select/iu);
		assert.deepEqual(clipboardDocument(clipboardProject(controller.project)), unselected);
		selectRange();
		const before = clipboardProject(controller.project);
		await assert.rejects(controller.actions.macros.run({ name: 'Positive', effects: [
			{ ...request, params: { ...request.params, reductionDb: 6 } },
		] }), /capture a noise profile/iu);
		assert.deepEqual(clipboardProject(controller.project), before);
		assert.equal(menu.items[0]?.disabled, false);
		assert.equal(await menu.items[0]?.onClick(), true);
		const macroPcm = await resultPcm();
		if (frequencyRange) {
			assert.ok(macroPcm.some(sample => sample !== 0), 'unselected frequencies retain their samples');
			assert.notDeepEqual(macroPcm, pcm.slice(0, frames), 'the selected frequencies change');
		} else {
			assert.deepEqual(macroPcm, output === 'reduce' ? pcm.slice(0, frames) : new Float32Array(frames));
		}

		controller.actions.edit.undo();
		selectRange();
		await controller.actions.effects.applySelection(request);
		assert.deepEqual(await resultPcm(), macroPcm);
		controller.actions.edit.undo();
		selectRange();
		const noiseProfile = await controller.actions.effects.captureNoiseProfile();
		assert.ok(noiseProfile);
		const withProfile = controller.actions.macros.library.save({ name: 'With profile',
			effects: [{ ...request, context: { noiseProfile } }],
		});
		const embeddedContext = withProfile.effects[0]?.context;
		assert.ok(embeddedContext && typeof embeddedContext === 'object' && 'noiseProfile' in embeddedContext);
		assert.deepEqual(embeddedContext.noiseProfile, noiseProfile);
		assert.equal(await controller.actions.macros.run(withProfile), true);
		assert.deepEqual(await resultPcm(), macroPcm);

		await controller.actions.project.flush();
		readOnly = true;
		releaseWriteLock();
		for (let attempt = 0; attempt < 100 && !controller.getSnapshot().readOnly; attempt++) {
			await waitForImmediate();
		}
		assert.equal(controller.getSnapshot().readOnly, true);
		const readOnlyDocument = clipboardProject(controller.project);
		assert.equal(await controller.actions.macros.run(draft), null);
		assert.deepEqual(clipboardProject(controller.project), readOnlyDocument);

		function selectRange() {
			controller.actions.timeline.setSelection(0, frames, { trackIds: [trackId], frequencyRange });
		}

		async function resultPcm() {
			const applied = clipboardProject(controller.project).clips.find(clip => clip.kind === 'audio' && clip.timelineStartFrame === 0);
			assert.ok(applied?.kind === 'audio');
			assert.equal(applied.durationFrames, frames);
			return storedChannel(store, applied.sourceId, 0);
		}
	});
}
