/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createTimelineProjectIndex } from '../src/common/editor/design-system-adapters/timeline.ts';
import { installReactTestDom, ReactTestElement } from './helpers/react-test-dom.ts';
import { registerMockModuleUrls } from './helpers/mock-module-urls.ts';
import { captureTestProperty } from './helpers/test-property-override.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

void test('late visible timeline rows receive their own previews', async context => {
	const rowUrl = `data:text/javascript,${encodeURIComponent('export const seen = new Map(), seenDrags = new Map(); export function MemoizedAudioTrackRow({track, recordingPreview, clipDragPreview}) { seen.set(track.id, recordingPreview); seenDrags.set(track.id, clipDragPreview); return null; }')}`;
	const hook = registerMockModuleUrls({ './MemoizedAudioTrackRow.jsx': rowUrl });
	const { TrackListView } = await import('../src/common/editor/ui/timeline/TrackListView.jsx');
	type ClipDrag = Readonly<{ clipId: string; trackId: string; timelineStartFrame: number }>;
	type ClipDragBatch = ClipDrag & Readonly<{ previews?: readonly ClipDrag[] }>;
	const { seen, seenDrags } = await import(rowUrl) as { seen: Map<string, unknown>; seenDrags: Map<string, ClipDragBatch | null> };
	const Component = TrackListView as React.ComponentType<Record<string, unknown>>;
	const dom = installReactTestDom(), root = createRoot(dom.container as unknown as Element);
	const globals = globalThis as typeof globalThis & { React?: typeof React; IS_REACT_ACT_ENVIRONMENT?: boolean };
	const { React: previousReact, IS_REACT_ACT_ENVIRONMENT: previousAct } = globals;
	const restoreIntersectionObserver = captureTestProperty(globalThis, 'IntersectionObserver');
	globals.React = React; globals.IS_REACT_ACT_ENVIRONMENT = true;
	Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, value: class {
		observe() {} unobserve() {} disconnect() {}
	} });
	context.mock.method(ReactTestElement.prototype, 'getBoundingClientRect', function (this: ReactTestElement) {
		const offscreen = this.hasAttribute('data-track-viewport-row') && Number(this.dataset.trackIndex) < 480;
		return { x: 0, y: offscreen ? 10_000 : 0, top: offscreen ? 10_000 : 0, bottom: offscreen ? 10_080 : 80, left: 0, right: 800, width: 800, height: 80 };
	});
	context.after(async () => {
		await act(async () => root.unmount()); dom.restore(); hook.deregister();
		restoreIntersectionObserver();
		globals.React = previousReact; globals.IS_REACT_ACT_ENVIRONMENT = previousAct;
	});
	let reads = 0;
	const previews = createFixtureArray(512, (index) => ({
		get trackId() { reads++; return `track-${index}`; }, durationFrames: index + 1,
	}));
	const tracks = createFixtureArray(512, index => ({ id: `track-${index}`, type: 'audio', name: `Input ${index}`, clipIds: [`clip-${index}`] }));
	const clips = createFixtureArray(tracks.length, index => ({ id: `clip-${index}`, timelineStartFrame: index * 48_000, durationFrames: 48_000 }));
	const project = { id: 'recording', tracks, clips, sources: [] };
	const projectIndex = createTimelineProjectIndex(project);
	const controller = { actions: { trackFolders: { selectedFolderId: () => null } } };
	const render = async (recordingPreviews: readonly unknown[], selectedTrackId = '', clipDragPreview: ClipDragBatch | null = null) => {
		await act(async () => root.render(<div data-timeline><Component project={project} controller={controller}
			snapshot={{ selectedTrackId, preferences: {} }} projectIndex={projectIndex} clipDragPreview={clipDragPreview}
			visualTrackHeight={() => 80} copy={{}} locale="en" waveformRulerState={{}}
			isFlatNavigation trackBaseTabIndex={0} selectedClipIdSet={new Set()} recordingPreviews={recordingPreviews} /></div>));
	};
	await render(previews);
	assert.equal(seen.size, 32);
	assert.equal(seen.get('track-511'), previews[511]);
	assert.ok(reads <= 512, `512 previews and 32 late visible rows read ${reads} track IDs; expected one pass`);
	reads = 0; await render(previews, 'track-500');
	assert.equal(reads, 0, 'selection-only publications retain the preview index');
	const replacement = { trackId: 'track-500', durationFrames: 9_000 };
	await render([replacement, ...previews, { trackId: 'track-500', durationFrames: 99_000 }]);
	assert.equal(seen.get('track-500'), replacement, 'the first duplicate retains its original object identity');
	await render([]);
	assert.equal(seen.get('track-500'), null, 'stopped recording removes the previous owner immediately');

	await context.test('multi-track drag previews only visit their origin and destination rows', async scenario => {
		const movement = createFixtureArray(128, index => ({ clipId: clips[index + 380].id,
			trackId: tracks[index + 381].id, timelineStartFrame: clips[index + 380].timelineStartFrame + 480 }));
		const batch = { ...movement[0], previews: movement };
		await render([], '', batch);
		const references = [...seenDrags.values()].reduce((count, row) => count + (row?.previews?.length ?? 0), 0);
		scenario.diagnostic(`${references} preview entries passed to ${seenDrags.size} visible rows for ${movement.length} dragged clips`);
		assert.equal(references, 57);
		for (const [trackId, row] of seenDrags) {
			const expected = movement.filter(preview => preview.trackId === trackId || projectIndex.trackByClipId.get(preview.clipId)?.id === trackId);
			if (expected.length) {
				assert.ok(row?.previews);
				assert.equal(row.previews.length, expected.length);
				for (const [index, preview] of expected.entries()) assert.strictEqual(row.previews[index], preview);
			} else assert.equal(row, null);
		}
		const published = seenDrags.get('track-500');
		await render([], 'track-500', batch);
		assert.strictEqual(seenDrags.get('track-500'), published, 'selection-only publications retain the row preview');
		const single = movement[100];
		await render([], '', single);
		assert.strictEqual(seenDrags.get('track-480'), single);
		assert.strictEqual(seenDrags.get('track-481'), single);
		assert.equal(seenDrags.get('track-482'), null);
		await render([]);
		assert.equal(seenDrags.get('track-500'), null, 'ending the drag restores the idle row identity');
	});
});
