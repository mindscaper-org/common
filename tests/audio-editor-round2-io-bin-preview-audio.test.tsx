/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import ProjectBinCard from '../src/common/editor/ui/workspace/ProjectBinCard.jsx';
import { installReactTestDom, reactProps } from './helpers/react-test-dom.ts';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';

test('a video-only Project Bin item cannot play deleted original audio, while a paired item retains it', () => {
	const previousReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
	Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
	try {
		const video = { id: 'video', kind: 'video', sourceId: 'video-source', title: 'Take', binItemId: 'item', sequenceId: 'main', sequenceStartFrame: 0, sequenceFrameCount: 60, sourceInFrame: 0, sourceFrameCount: 60 };
		const source = { id: 'video-source', kind: 'video', frameRate: { num: 30, den: 1 }, sourceFrameCount: 60, sampleFrameCount: 96_000, sampleRate: 48_000 };
		const audio = { id: 'audio', kind: 'audio', sourceId: 'audio-source', title: 'Take Audio', binItemId: 'item', durationFrames: 96_000, sourceDurationFrames: 96_000, sourceStartFrame: 0, timelineStartFrame: 0 };
		const render = (withAudio: boolean) => renderToStaticMarkup(<ProjectBinCard
			clip={video} itemClips={withAudio ? [video, audio] : [video]} source={source} sources={[source]}
			project={{ id: 'project', schemaVersion: 17, sampleRate: 48_000, primarySequenceId: 'main', sequences: [{ id: 'main', rate: { num: 30, den: 1 } }], sources: [source] }}
			controller={{ actions: { projectBin: { getVisualData: () => ({ mediaUrl: 'blob:original-with-audio' }), instanceCount: () => 0 } } }}
			copy={ENGLISH_COPY} locale="en" mutationBlocked={false} missing={false} selectedMediaTrack={null}
			preview={{ clipId: 'video', binItemId: 'item', kind: 'video', state: 'playing' }}
			run={() => undefined} onOpenMenu={() => undefined} onDragEnd={() => undefined}
		/>);
		const silent = render(false);
		assert.match(silent, /No audio/u);
		assert.match(silent, /<video\b[^>]*\bmuted=""/u, 'removing the companion must silence the embedded original');
		const paired = render(true);
		assert.match(paired, /With audio/u);
		assert.doesNotMatch(paired, /<video\b[^>]*\bmuted=""/u);
	} finally {
		if (previousReact) Object.defineProperty(globalThis, 'React', previousReact);
		else Reflect.deleteProperty(globalThis, 'React');
	}
});

test('a decoder failure after a Project Bin video starts retires its companion audio and allows Play again', async t => {
	const dom = installReactTestDom();
	const previousReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
	Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
	const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
	const previousAct = globals.IS_REACT_ACT_ENVIRONMENT;
	globals.IS_REACT_ACT_ENVIRONMENT = true;
	const document = dom.container.ownerDocument;
	const createElement = document.createElement.bind(document);
	let plays = 0;
	t.mock.method(document, 'createElement', (tag: string) => {
		const element = createElement(tag);
		if (tag === 'video') Object.assign(element, { currentTime: 0, readyState: 1, error: null,
			play: async () => { plays += 1; }, pause() {} });
		return element;
	});
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(dom.container as unknown as Element);
	t.after(async () => {
		await act(async () => root.unmount());
		dom.restore();
		if (previousReact) Object.defineProperty(globalThis, 'React', previousReact);
		else Reflect.deleteProperty(globalThis, 'React');
		globals.IS_REACT_ACT_ENVIRONMENT = previousAct;
	});
	const video = { id: 'video', kind: 'video', sourceId: 'video-source', title: 'Take', binItemId: 'item',
		sequenceId: 'main', sequenceStartFrame: 0, sequenceFrameCount: 60, sourceInFrame: 0, sourceFrameCount: 60 };
	const picture = { id: 'video-source', kind: 'video', frameRate: { num: 30, den: 1 },
		sourceFrameCount: 60, sampleFrameCount: 96_000, sampleRate: 48_000 };
	const audio = { id: 'audio', kind: 'audio', sourceId: 'audio-source', durationFrames: 96_000 };
	const pcm = { id: 'audio-source', kind: 'audio', frameCount: 96_000, sampleRate: 48_000, channelCount: 1 };
	const project = { id: 'project', schemaVersion: 17, sampleRate: 48_000,
		primarySequenceId: 'main', sequences: [{ id: 'main', rate: { num: 30, den: 1 } }], sources: [picture, pcm] };
	let preview: { clipId: string; binItemId: string; kind: string; state: string;
		audioSourceId: string; videoPlaybackSession: object } | null = null;
	let stops = 0;
	const controller = { actions: { projectBin: {
		getVisualData: () => ({ mediaUrl: 'blob:recorded-take' }), instanceCount: () => 0,
		playPause() {
			preview = { clipId: 'video', binItemId: 'item', kind: 'video', state: 'playing',
				audioSourceId: pcm.id, videoPlaybackSession: {} };
			render();
		},
		stopPreview() { stops += 1; preview = null; render(); },
	} } };
	function render(): void {
		root.render(<ProjectBinCard clip={video} itemClips={[video, audio]} source={picture} sources={project.sources}
			project={project} controller={controller} copy={ENGLISH_COPY} locale="en" mutationBlocked={false}
			missing={false} selectedMediaTrack={null} preview={preview} run={(operation: () => unknown) => operation()}
			onOpenMenu={() => undefined} onDragEnd={() => undefined} />);
	}
	await act(async () => render());
	const play = () => dom.one(`[aria-label="${ENGLISH_COPY.play}: Take"]`);
	await act(async () => { reactProps(play()).onClick?.(); });
	const failed = dom.one('video');
	assert.equal(plays, 1);
	Reflect.set(failed, 'error', { code: 3 });
	await act(async () => { reactProps(failed).onError?.({ currentTarget: failed }); });
	assert.deepEqual({ stops, videoMounted: dom.find('video') !== null }, { stops: 1, videoMounted: false });
	await act(async () => { reactProps(play()).onClick?.(); });
	assert.equal(plays, 2);
	assert.ok(dom.find('video'));
});
