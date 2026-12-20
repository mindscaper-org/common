/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createLabeledJoinBoundaryProject } from './helpers/labeled-join-boundary-project.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

for (const variant of ['outside-sources', 'outside-gain', 'compatible', 'inside-source', 'point'] as const) {
	test(`Labeled Audio Join preserves the requested boundaries for ${variant}`, async context => {
		const { controller, store } = await controllerSession(context);
		const project = createLabeledJoinBoundaryProject(variant);
		for (const [index, source] of project.sources.entries()) {
			assert.ok(source.kind === 'audio');
			const writer = await store.beginSourceWrite(source.storageKey, source);
			await writer.write([new Float32Array(source.frameCount).fill((index + 1) / 8)]);
			await writer.commit();
		}
		await store.saveProject(project);
		await controller.actions.project.open(project);
		controller.actions.timeline.setExactSelection(4800, 14_400, { trackIds: ['audio', 'labels'] });
		const before = controller.project;
		assert.ok(before);
		controller.actions.edit.labeledJoin();
		if (variant === 'inside-source' || variant === 'point') {
			assert.match(String(controller.getSnapshot().status.message), /different processing or source regions must be rendered before joining/u);
			assert.equal(controller.project, before);
			return;
		}
		const joined = controller.project;
		assert.ok(joined);
		const actual = joined.clips.map(clip => [clip.id, clip.sourceId, clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames, clip.gain]);
		if (variant === 'compatible') {
			assert.deepEqual(actual, [['outside-left', 'programme', 0, 0, 19_200, 1]]);
		} else {
			const sharedSource = variant === 'outside-gain';
			const gain = sharedSource ? .5 : 1;
			assert.deepEqual(actual, [
				['outside-left', sharedSource ? 'programme' : 'earlier', 0, 0, 4800, gain],
				['first', 'programme', 4800, 4800, 9600, 1],
				['outside-right', sharedSource ? 'programme' : 'later', 14_400, sharedSource ? 14_400 : 0, 4800, gain],
			]);
		}
		assert.deepEqual(joined.sources, before.sources);
		assert.deepEqual(joined.tracks.find(track => track.type === 'label'), before.tracks.find(track => track.type === 'label'));
		await controller.actions.edit.undo();
		assert.deepEqual(controller.project?.clips, before.clips);
	});
}
