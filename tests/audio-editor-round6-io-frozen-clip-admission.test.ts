/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { computeAudioTrackFreezeDigestsV1 } from '../src/common/editor/audio-track-freeze-v21.ts';
import { exportClipCount, resolveExportClips } from '../src/common/editor/export-clip-boundaries.ts';
import { createExportClipProject } from '../src/common/editor/export-clips.ts';

function projects() {
	const source = createAudioSource({ id: 'voice', sampleRate: 48_000, frameCount: 512,
		channelCount: 2, contentSha256: 'ab'.repeat(32) });
	const clip = createAudioClip({ id: 'clip', sourceId: source.id, timelineStartFrame: 0,
		durationFrames: 512, sourceStartFrame: 0, sourceDurationFrames: 512 });
	const track = createAudioTrack({ id: 'track', clipIds: [clip.id],
		effects: [{ id: 'delay', type: 'delay', enabled: true, params: {} }] });
	const project = createSoundscaperProject({ id: 'programme', sources: [source], clips: [clip], tracks: [track] });
	const sourceContentIdentities = [{ sourceId: source.id, contentSha256: source.contentSha256! }];
	const freeze = { schemaVersion: 1 as const, derivedSourceId: 'frozen', renderStartFrame: 0,
		renderFrameCount: 1024, capturePosition: 'post-insert-pre-strip' as const,
		...computeAudioTrackFreezeDigestsV1({ sampleRate: project.sampleRate, renderStartFrame: 0,
			renderFrameCount: 1024, track, clips: [clip], sourceContentIdentities,
			automationLanes: [], tempoMap: project.tempoMap }) };
	const derived = createAudioSource({ id: freeze.derivedSourceId, sampleRate: project.sampleRate,
		frameCount: freeze.renderFrameCount, channelCount: 2, contentSha256: 'cd'.repeat(32) });
	const frozen = createSoundscaperProject({
		...project, sources: [source, derived], tracks: [createAudioTrack({ ...track, audioFreeze: freeze })],
	});
	return { project, frozen };
}

test('ordinary editable audio offers Individual clips', () => {
	const { project } = projects();
	assert.equal(exportClipCount(project), 1);
});

test('a project with a freeze offers the same isolated clip render with its track effects', () => {
	const { frozen } = projects();
	const before = structuredClone(frozen);
	assert.equal(exportClipCount(frozen), 1);
	const [clip] = resolveExportClips(frozen, { startFrame: 0, endFrame: 1024 });
	assert.ok(clip);
	assert.equal(clip.durationFrames, 512);
	const render = createExportClipProject(frozen, { trackId: clip.trackId, clipId: clip.clipId });
	const [track] = render.tracks;
	assert.ok(track?.type === 'audio');
	assert.deepEqual(render.clips.map(({ sourceId }) => sourceId), ['voice']);
	assert.equal(Object.hasOwn(track, 'audioFreeze'), false);
	assert.deepEqual(track.effects.map(({ id }) => id), ['delay']);
	assert.deepEqual(structuredClone(frozen), before);
});
