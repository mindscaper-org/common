/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isUnboundInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import type { NativeProjectClip } from '../src/common/editor/controller/document/native-project-types.ts';
import { createOtioExport } from '../src/common/editor/otio-export.ts';
import { validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';

const SAMPLE_RATE = 48_000;

function timeline(withEarlierCut = false): File {
	const clip = { id: 'cut', kind: 'audio', sourceId: 'media', title: 'Phrase', timelineStartFrame: 24_000, durationFrames: 24_000, sourceStartFrame: 12_000 };
	const earlier = { ...clip, id: 'lead', title: 'Lead', timelineStartFrame: 0, durationFrames: 3_000, sourceStartFrame: 1_000 };
	const clips = withEarlierCut ? [earlier, clip] : [clip];
	const { text } = createOtioExport({ sequenceRate: { num: 25, den: 1 }, project: {
		id: 'fixture', title: 'Imported edit', sampleRate: SAMPLE_RATE,
		sources: [{ id: 'media', kind: 'audio', name: 'voice.wav', storageKey: 'media/original.wav', frameCount: SAMPLE_RATE, sampleRate: SAMPLE_RATE, channelCount: 1 }],
		tracks: [{ id: 'track', type: 'audio', name: 'Voice', clipIds: clips.map(cut => cut.id) }],
		clips,
	} });
	return new File([text], 'edit.otio');
}

function audio(name: string, frames: number, sample: number, sampleRate = SAMPLE_RATE): File {
	return new File([Uint8Array.from(encodeWav([new Float32Array(frames).fill(sample)], { sampleRate, float: true }))], name);
}

function audioGeometry(clip: NativeProjectClip) {
	assert.ok('timelineStartFrame' in clip && 'sourceStartFrame' in clip && 'durationFrames' in clip);
	return [clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames];
}

function observeSourceWrites(runtime: ReturnType<typeof createFixture>['runtime']) {
	const staged: number[] = [];
	const commits: string[] = [];
	const deletes: string[] = [];
	runtime.store.beginSourceWrite = async sourceId => ({
		write: async channels => { staged.push(channels[0]![0]!); },
		commit: async () => { commits.push(sourceId); },
		abort: async () => undefined,
	});
	runtime.store.deleteSource = async id => { deletes.push(id); };
	return { staged, commits, deletes };
}

async function open(input: File, ...mediaFiles: File[]) {
	let next = 0;
	const { runtime } = createFixture({ createStableId: prefix => `${prefix}-${++next}` });
	const writes = observeSourceWrites(runtime);
	const result = await createNativeProjectService(runtime).openInterchange(input, { mediaFiles });
	assert.ok(result);
	assert.doesNotThrow(() => validateCurrentAudioEditorProject(result.project));
	return { result, ...writes };
}

test('OTIO imports the complete authored alias when the exact WAV ends at the first cut', async () => {
	const exact = audio('original.wav', 11_025, .25, 44_100);
	const alias = audio('voice.wav', SAMPLE_RATE, .5);
	const { result, staged, commits, deletes } = await open(timeline(), alias, exact);
	assert.deepEqual(result.companionFiles, [exact, alias]);
	assert.equal(result.project.sources[0]?.name, alias.name);
	assert.deepEqual(result.project.clips.map(audioGeometry), [[24_000, 12_000, 24_000]]);
	assert.ok(staged.length && staged.every(sample => sample === .5));
	assert.deepEqual(commits, [result.project.sources[0]?.id]);
	assert.deepEqual(deletes, []);
	assert.ok(!result.report.items.some(item => item.severity !== 'info'));
});

test('OTIO keeps untouched offline cut timing when all known WAVs end before it', async () => {
	const exact = audio('original.wav', 6_000, .25);
	const alias = audio('voice.wav', 9_000, .5);
	const { result, staged, commits, deletes } = await open(timeline(), exact, alias);
	assert.deepEqual(result.companionFiles, [exact, alias]);
	assert.deepEqual(result.project.clips.map(audioGeometry), [[24_000, 12_000, 24_000]]);
	const diagnostics = result.report.items.filter(item => item.severity !== 'info');
	assert.deepEqual(diagnostics.map(item => [item.code, item.severity]), [['otio.media-missing', 'warning']]);
	assert.match(diagnostics[0]?.message ?? '', /ends before.+relink|ends before.+assign/iu);
	assert.deepEqual(staged, []);
	assert.deepEqual(commits, []);
	assert.deepEqual(deletes, []);
});

test('partially usable exact OTIO media keeps its PCM and the remaining offline edit', async () => {
	const exact = audio('original.wav', 18_000, .25);
	const alias = audio('voice.wav', SAMPLE_RATE, .5);
	const { result, staged } = await open(timeline(), exact, alias);
	assert.deepEqual(result.companionFiles, [exact]);
	assert.deepEqual(result.project.clips.map(audioGeometry), [[24_000, 12_000, 6_000], [30_000, 18_000, 18_000]]);
	const [playable, offline] = result.project.clips;
	assert.equal(playable?.sourceId, result.project.sources[0]?.id);
	const offlineSource = result.project.sources.find(source => source.id === offline?.sourceId);
	assert.ok(isUnboundInterchangeAudioSource(offlineSource));
	assert.equal(offlineSource.frameCount, 36_000);
	const report = result.report.items.find(item => item.code === 'otio.clip-tail-retained-offline');
	assert.ok(report);
	assert.equal(report.disposition, 'missing');
	assert.match(report.message ?? '', /Relink in the clip menu/u);
	assert.ok(staged.length && staged.every(sample => sample === .25));
});

test('an earlier playable OTIO cut keeps exact media even if it cannot cover every later cut', async () => {
	const exact = audio('original.wav', 6_000, .25);
	const alias = audio('voice.wav', SAMPLE_RATE, .5);
	const { result, staged } = await open(timeline(true), exact, alias);
	assert.deepEqual(result.companionFiles, [exact]);
	assert.deepEqual(result.project.clips.map(audioGeometry), [[0, 1_000, 3_000], [24_000, 12_000, 24_000]]);
	assert.ok(isUnboundInterchangeAudioSource(result.project.sources.find(source => source.id === result.project.clips[1]?.sourceId)));
	assert.ok(result.report.items.some(item => item.code === 'otio.clip-out-of-range' && item.disposition === 'missing'));
	assert.ok(staged.length && staged.every(sample => sample === .25));
});

test('failed OTIO activation rolls back the sole staged alias', async () => {
	let next = 0;
	const { runtime, switched } = createFixture({ createStableId: prefix => `${prefix}-${++next}`,
		switchProject: async () => { throw new Error('test activation failure'); } });
	const { staged, commits, deletes } = observeSourceWrites(runtime);
	const exact = audio('original.wav', 6_000, .25);
	const alias = audio('voice.wav', SAMPLE_RATE, .5);
	await assert.rejects(createNativeProjectService(runtime).openInterchange(timeline(), { mediaFiles: [exact, alias] }), /test activation failure/u);
	assert.ok(staged.length && staged.every(sample => sample === .5));
	assert.equal(commits.length, 1);
	assert.deepEqual(deletes, commits);
	assert.deepEqual(switched, []);
});
