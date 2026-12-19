/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createAudioWarpClipAuthority } from '../src/common/editor/audio-warp-clip-authority.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createSoundscaperProjectStore } from '../src/soundscaper/editor-project-store.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { deferred } from './helpers/async-test-control.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const START = 100;
const FRAMES = 512;

for (const edits of [false, true]) void test(`Smooth commits the captured samples after a new selection${edits ? ' and other edits' : ''}`, async context => {
	const f = await fixture(context);
	const edit = await f.start();
	try {
		if (edits) {
			await f.controller.actions.project.rename('Renamed project');
			f.controller.actions.track.update(f.otherTrack.id, { name: 'Renamed other track' });
			f.controller.actions.clip.update(f.clip.id, { title: 'Renamed edited clip' });
		}
		f.controller.actions.timeline.selectClip(f.otherClip.id);
		f.controller.actions.timeline.setSelection(130, 138, { trackIds: [f.otherTrack.id], clipIds: [f.otherClip.id] });
	} finally { edit.resume(); }
	const beforeCommit = f.project();
	const completed = await edit.result;
	if ('error' in completed) throw completed.error;
	assert.ok(completed.result);
	const after = f.project();
	assert.deepEqual(after.selection, beforeCommit.selection);
	assert.equal(after.title, beforeCommit.title);
	assert.deepEqual(after.tracks, beforeCommit.tracks);
	assert.deepEqual(after.clips.find(clip => clip.id === f.otherClip.id), beforeCommit.clips.find(clip => clip.id === f.otherClip.id));
	const edited = after.clips.find(clip => clip.id === f.clip.id);
	assert.equal(edited?.title, beforeCommit.clips.find(clip => clip.id === f.clip.id)?.title);
	if (edits) {
		assert.equal(after.title, 'Renamed project');
		assert.equal(after.tracks.find(track => track.id === f.otherTrack.id)?.name, 'Renamed other track');
		assert.equal(edited?.title, 'Renamed edited clip');
	}
	assert.equal(edited?.sourceId, edit.sourceId);
	const source = after.sources.find(candidate => candidate.id === edit.sourceId);
	assert.ok(source?.kind === 'audio');
	const [pcm] = await readCustodyPcm(f.store, source);
	assert.deepEqual(Array.from(pcm!.slice(START - 1, START + 4)), [0, Math.fround(1 / 3), Math.fround(2 / 9), Math.fround(1 / 9), 0]);
	f.controller.actions.edit.undo();
	assert.deepEqual(f.project().clips, beforeCommit.clips);
	assert.equal(f.project().title, beforeCommit.title);
});

void test('Smooth leaves a later change of track focus intact', async context => {
	const f = await fixture(context);
	const edit = await f.start();
	try {
		f.controller.actions.timeline.selectTrack(f.otherTrack.id);
		assert.equal(f.controller.getSnapshot().selectedTrackId, f.otherTrack.id);
	} finally { edit.resume(); }
	const completed = await edit.result;
	assert.ok('result' in completed && completed.result);
	assert.equal(f.controller.getSnapshot().selectedTrackId, f.otherTrack.id);
	assert.equal(f.project().clips.find(clip => clip.id === f.clip.id)?.sourceId, edit.sourceId);
});

for (const change of ['source', 'move', 'loop phase', 'warp interior', 'track lock'] as const) {
	void test(`Smooth rolls back when the target ${change} changes`, async context => {
		const f = await fixture(context);
		if (change === 'loop phase') {
			f.controller.actions.clip.update(f.clip.id, { loop: { periodFrames: FRAMES, durationFrames: FRAMES * 2 } });
		}
		if (change === 'warp interior') setWarp(f, 300);
		const edit = await f.start();
		try {
			switch (change) {
				case 'source':
					f.controller.actions.edit.commit({ type: 'clip/replace-source', clipId: f.clip.id, sourceId: f.otherClip.sourceId });
					break;
				case 'move':
					f.controller.actions.edit.commit({ type: 'clip/move', clipId: f.clip.id, timelineStartFrame: 24 });
					break;
				case 'loop phase':
					f.controller.actions.clip.update(f.clip.id, {
						loop: { periodFrames: FRAMES, durationFrames: FRAMES * 2, offsetFrames: 16 },
					});
					break;
				case 'warp interior': setWarp(f, 320); break;
				case 'track lock': {
					f.controller.actions.track.update(f.track.id, { locked: true });
					const track = f.project().tracks.find(track => track.id === f.track.id);
					assert.ok(track && 'locked' in track && track.locked === true);
					break;
				}
			}
		} finally { edit.resume(); }
		const beforeCommit = f.project();
		const completed = await edit.result;
		assert.ok('error' in completed && completed.error instanceof Error, JSON.stringify(completed));
		assert.match(completed.error.message, change === 'track lock' ? /locked/iu : /the clip changed/iu);
		assert.deepEqual(f.project(), beforeCommit);
		assert.equal(await f.store.getSourceMetadata(edit.sourceId), null);
	});
}

void test('Smooth discards the completed derived write after opening a different project', async context => {
	const f = await fixture(context);
	const edit = await f.start();
	try {
		await f.controller.actions.project.create({ title: 'Other document' });
	} finally { edit.resume(); }
	assert.deepEqual(await edit.result, { result: null });
	assert.equal(f.project().title, 'Other document');
	assert.equal(f.project().clips.length, 0);
	assert.equal(await f.store.getSourceMetadata(edit.sourceId), null);
});

async function fixture(context: TestContext) {
	const store = createSoundscaperProjectStore({ indexedDB: createInstrumentedIndexedDB(), preferOpfs: false });
	const realWrite = store.writeDerivedSource.bind(store);
	const reached = deferred<string>();
	const gate = deferred<void>();
	store.writeDerivedSource = async (...args) => {
		const written = await realWrite(...args);
		reached.resolve(args[0]);
		await gate.promise;
		return written;
	};
	const { controller } = await controllerSession(context, { store });
	const pcm = new Float32Array(FRAMES);
	pcm[START] = 1;
	const bytes = Uint8Array.from(encodeWav([pcm], { sampleRate: 48_000, float: true }));
	await controller.actions.project.importFiles([
		new File([bytes], 'Click.wav', { type: 'audio/wav' }),
		new File([bytes], 'Other.wav', { type: 'audio/wav' }),
	]);
	const project = () => clipboardProject(controller.project);
	const initial = project();
	const [clip, otherClip] = initial.clips;
	assert.ok(clip && otherClip);
	const track = initial.tracks.find(track => Array.isArray(track.clipIds) && track.clipIds.includes(clip.id));
	const otherTrack = initial.tracks.find(track => Array.isArray(track.clipIds) && track.clipIds.includes(otherClip.id));
	assert.ok(track && otherTrack);
	assert.notEqual(track.id, otherTrack.id);
	assert.notEqual(clip.sourceId, otherClip.sourceId);
	return { controller, store, project, clip, track, otherClip, otherTrack, async start() {
		controller.actions.timeline.setZoom(100);
		controller.actions.timeline.selectClip(clip.id);
		controller.actions.timeline.setExactSelection(START, START + 8, { trackIds: [track.id], clipIds: [clip.id] });
		const result = controller.actions.sampleEdit.smooth({ clipId: clip.id, channel: 0 }).then(
			value => ({ result: value }), (error: unknown) => ({ error }),
		);
		const sourceId = await Promise.race([reached.promise, result.then(value => { throw new Error('Smooth skipped the storage gate', { cause: value }); })]);
		return { result, sourceId, resume: () => gate.resolve() };
	} };
}

function setWarp(f: Awaited<ReturnType<typeof fixture>>, interior: number) {
	const authority = createAudioWarpClipAuthority(f.project() as Parameters<typeof createAudioWarpClipAuthority>[0], f.clip.id);
	f.controller.actions.edit.commit({
		type: 'audio-warp/set', clipId: f.clip.id,
		expectedClipAuthority: { ...authority },
		warpMap: { feature: 'audio-warp', points: [[0, 0], [200, 200], [300, interior], [FRAMES, FRAMES]]
			.map(([outer, source]) => ({ outer, source, mode: 'forward' })) },
	});
}
