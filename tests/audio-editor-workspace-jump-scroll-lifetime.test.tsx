/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import React, { useRef } from 'react';
import { EditorProjectGeneration } from '../src/common/editor/controller/shared/lifecycle.ts';
import { useTimelineNavigation } from '../src/common/editor/ui/workspace/useTimelineNavigation.js';
import { mountPhotoImportUi } from './helpers/photo-import-options-react-fixture.tsx';

for (const reopen of [false, true]) test(`Jump to End cannot scroll ${reopen ? 'a reopened activation' : 'a different project'} before paint`, async context => {
	const generation = new EditorProjectGeneration();
	let project = { id: 'programme', sampleRate: 48_000 };
	generation.activate(project.id);
	let positionFrame = 0;
	const snapshot = { timeline: { pixelsPerSecond: 120 } };
	const controller = {
		getSnapshot: () => ({ ...snapshot, project }),
		getTelemetrySnapshot: () => ({ positionFrame }),
		captureProjectGeneration: (id: string | null) => generation.capture(id),
		actions: { transport: { jumpEnd() { positionFrame = 480_000; } } },
	};
	const animationFrames: FrameRequestCallback[] = [];
	const prior = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
	context.after(() => {
		if (prior) Object.defineProperty(globalThis, 'requestAnimationFrame', prior); else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
	});
	function View() {
		const workspace = useRef<HTMLElement>(null);
		const { jumpToEnd } = useTimelineNavigation({ controller, editorRef: workspace, workspaceRef: workspace, project, snapshot,
			run: (operation: () => unknown) => operation() });
		return <main ref={workspace}><button onClick={jumpToEnd}>Jump to End</button><div className="audio-editor-timeline-scroll" /></main>;
	}
	const mounted = await mountPhotoImportUi(() => <View />);
	try {
		Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: (callback: FrameRequestCallback) => {
			animationFrames.push(callback); return animationFrames.length;
		} });
		const scroll = mounted.dom.one('.audio-editor-timeline-scroll') as unknown as HTMLElement;
		Object.defineProperties(scroll, { clientWidth: { value: 800 }, scrollWidth: { value: 10_000 }, scrollLeft: { value: 77, writable: true } });
		await mounted.event('button', 'onClick');
		assert.equal(animationFrames.length, 1);
		project = { ...project, id: reopen ? project.id : 'other-programme', sampleRate: 44_100 };
		generation.activate(project.id);
		positionFrame = 960_000;
		animationFrames.shift()!(0);
		assert.equal(scroll.scrollLeft, 77);
		await mounted.render();
		await mounted.event('button', 'onClick');
		animationFrames.shift()!(16);
		assert.ok(scroll.scrollLeft > 77, 'the current gesture still brings the end into view');
	} finally { await mounted.dispose(); }
});
