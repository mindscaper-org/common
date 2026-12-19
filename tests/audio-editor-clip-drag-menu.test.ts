import assert from 'node:assert/strict';
import test from 'node:test';
import { createClipDragMenuItems } from '../src/common/editor/ui/timeline/clip-drag-menu-model.ts';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { clipboardProject, createClipboardCustody } from './helpers/clipboard-source-custody.ts';

test('clip drag menus select the source track and offer compatible time-preserving destinations', () => {
	const selected: string[][] = [];
	const moved: Array<[string, string]> = [];
	const items = createClipDragMenuItems({
		project: {
			tracks: [{ id: 'a', name: 'A', type: 'audio', clipIds: ['one', 'two'] },
				{ id: 'labels', name: 'Labels', type: 'label' },
				{ id: 'b', name: 'B', type: 'audio', clipIds: [] },
				{ id: 'video', name: 'Video', type: 'video', clipIds: [] }],
			clips: [{ id: 'one', kind: 'audio' }, { id: 'two', kind: 'audio' }],
		},
		clipId: 'one', blocked: false,
		copy: { selectTrackClips: 'Select all clips on this track', moveClipPreserveTime: 'Move to track (preserve time)' },
		select: (ids) => { selected.push([...ids]); },
		move: (clipId, trackId) => { moved.push([clipId, trackId]); },
	});
	items[0]?.onClick?.();
	assert.deepEqual(selected, [['one', 'two']]);
	assert.deepEqual(items[1]?.items?.map((item) => item.label), ['B']);
	assert.equal(items[0]?.id, 'clip-select-track-clips');
	assert.equal(items[1]?.items?.[0]?.id, 'clip-move-preserve-time-b');
	items[1]?.items?.[0]?.onClick?.();
	assert.deepEqual(moved, [['one', 'b']]);
});


test('clip move menu respects live track locks and preserves time on an editable destination', async context => {
	const { controller, open } = await createClipboardCustody(context);
	const project = createSoundscaperProject({ id: 'preserve-time-menu', sampleRate: 48_000,
		sources: [{ id: 'audio', kind: 'audio', storageKey: 'audio', sampleRate: 48_000, frameCount: 128, channelCount: 1 }],
		tracks: [
			{ id: 'from', type: 'audio', name: 'Source', clipIds: ['take'] },
			{ id: 'locked', type: 'audio', name: 'Protected', clipIds: [] },
			{ id: 'open', type: 'audio', name: 'Editable', clipIds: [] },
		],
		clips: [{ id: 'take', sourceId: 'audio', timelineStartFrame: 42, sourceStartFrame: 0, durationFrames: 64 }],
	});
	await open(project, new Map([['audio', [new Float32Array(128)]]]));
	controller.actions.track.update('locked', { locked: true });
	const menu = () => createClipDragMenuItems({
		project: projectForRuntimeConsumers(clipboardProject(controller.project)), clipId: 'take', blocked: false,
		copy: { selectTrackClips: 'Select all clips on this track', moveClipPreserveTime: 'Move to track (preserve time)' },
		select: ids => ids.forEach((id, index) => controller.actions.timeline.selectClip(id, { additive: index > 0 })),
		move: (clipId, trackId) => controller.actions.clip.move(clipId, trackId, 42, { preserveTime: true }),
	});
	const [select, move] = menu();
	assert.ok(select && move);
	assert.equal(select.disabled, false);
	assert.equal(move.disabled, false);
	const [locked, editable] = move.items ?? [];
	assert.ok(locked && editable);
	assert.deepEqual([locked.label, locked.disabled, locked.onClick], ['Protected', true, undefined]);
	assert.deepEqual([editable.label, editable.disabled], ['Editable', false]);
	select.onClick?.();
	assert.deepEqual(controller.project?.selection.clipIds, ['take']);
	await editable.onClick?.();
	const moved = clipboardProject(controller.project);
	assert.deepEqual(moved.tracks.find(track => track.id === 'open')?.clipIds, ['take']);
	assert.equal(moved.clips.find(clip => clip.id === 'take')?.timelineStartFrame, 42);

	controller.actions.track.update('from', { locked: true });
	assert.equal(menu()[1]?.disabled, true, 'the submenu has no enabled destinations');
	controller.actions.track.update('from', { locked: false });
	controller.actions.track.update('open', { locked: true });
	const [lockedSelect, lockedMove] = menu();
	assert.equal(lockedSelect?.disabled, false, 'a locked source can still be selected');
	assert.equal(lockedMove?.disabled, true);
	assert.ok(lockedMove?.items?.every(item => item.disabled && !item.onClick));
});

test('a time-preserving move offers only destinations that fit the whole selected group', async context => {
	const { controller, open } = await createClipboardCustody(context);
	const project = createSoundscaperProject({ id: 'preserve-time-group-menu', sampleRate: 48_000,
		sources: [{ id: 'audio', kind: 'audio', storageKey: 'audio', sampleRate: 48_000, frameCount: 128, channelCount: 1 }],
		tracks: [
			{ id: 'spare', type: 'audio', name: 'Upper', clipIds: [] },
			{ id: 'middle', type: 'audio', name: 'Middle', clipIds: ['first'] },
			{ id: 'lower', type: 'audio', name: 'Lower', clipIds: ['second'] },
		],
		clips: [
			{ id: 'first', sourceId: 'audio', timelineStartFrame: 42, sourceStartFrame: 0, durationFrames: 64 },
			{ id: 'second', sourceId: 'audio', timelineStartFrame: 80, sourceStartFrame: 0, durationFrames: 32 },
		],
	});
	await open(project, new Map([['audio', [new Float32Array(128)]]]));
	controller.actions.timeline.selectClip('first');
	controller.actions.timeline.setExactSelection(42, 112, { trackIds: ['middle', 'lower'], clipIds: ['first', 'second'] });
	const menu = () => createClipDragMenuItems({
		project: projectForRuntimeConsumers(clipboardProject(controller.project)), clipId: 'first', blocked: false,
		copy: { selectTrackClips: 'Select all clips on this track', moveClipPreserveTime: 'Move to track (preserve time)' },
		select: () => undefined,
		move: (clipId, trackId) => controller.actions.clip.move(clipId, trackId, 42, { preserveTime: true }),
	})[1];
	assert.deepEqual(menu()?.items?.map(item => [item.label, item.disabled]), [['Upper', false], ['Lower', true]]);
	assert.equal(menu()?.items?.[1]?.onClick, undefined);
	controller.actions.track.update('lower', { locked: true });
	assert.equal(menu()?.disabled, true, 'the group includes a locked source track');
	controller.actions.track.update('lower', { locked: false });
	await menu()?.items?.[0]?.onClick?.();
	const moved = clipboardProject(controller.project);
	assert.deepEqual(moved.tracks.map(track => track.clipIds), [['first'], ['second'], []]);
	assert.deepEqual(moved.clips.map(clip => clip.timelineStartFrame), [42, 80]);
});
