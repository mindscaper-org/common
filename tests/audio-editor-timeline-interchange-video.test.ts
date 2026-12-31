/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { stageTimelineInterchangeVideo, type TimelineInterchangeFinalizer } from '../src/common/editor/controller/import/internal/interchange/timeline-interchange-video.ts';
import { probeVideoTiming } from '../src/common/editor/video-timing-probe.ts';
import { registeredVideoTimingIndex } from '../src/common/editor/video-source-time.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { buildTimelineInterchangeProject } from '../src/common/editor/timeline-interchange-project.ts';
import { parseTimelineInterchange } from '../src/common/editor/timeline-interchange-import.ts';
import type { OwnedMediaAssetWriter } from '../src/common/editor/storage/media-asset-write-contract.ts';
import type { TimelineInterchangeDocument } from '../src/common/editor/timeline-interchange-types.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

function memoryStore() {
	const assets = new Map<string, { metadata: Readonly<Record<string, unknown>>; blob: Blob }>();
	return { assets,
		getMediaAssetMetadata: async (key: string) => assets.get(key)?.metadata ?? null,
		loadMediaAsset: async (key: string) => assets.get(key)?.blob ?? null,
		beginMediaAssetWrite: async (key: string, metadata: Readonly<Record<string, unknown>>, options: Readonly<{ expectedBytes: number; expectedSha256: string }>): Promise<OwnedMediaAssetWriter> => {
			let written = 0;
			const chunks: Uint8Array<ArrayBuffer>[] = [];
			const commit = async () => {
				const value = { metadata: { ...metadata, sha256: options.expectedSha256, size: written }, blob: new Blob(chunks) };
				assets.set(key, value);
				return { metadata: value.metadata, discardIfCurrent: async () => assets.get(key) === value ? assets.delete(key) : false };
			};
			return { maximumChunkBytes: 1024, get bytesWritten() { return written; },
				write: async bytes => { chunks.push(new Uint8Array(bytes)); written += bytes.length; },
				commit: async () => (await commit()).metadata, commitOwned: commit, abort: async () => undefined };
		},
	};
}

async function fixture(characteristics?: unknown) {
	const blob = new Blob(['original-video'], { type: 'video/webm' });
	const probe = await probeVideoTiming(blob, { probes: [{ id: 'fixture', async probe() { return {
		timescale: 1000, presentationTicks: [0n, 40n, 100n, 140n], finalFrameDurationTicks: 60n, nominalRate: { num: 25, den: 1 }, characteristics,
	}; } }] });
	const store = memoryStore(), finalizers: TimelineInterchangeFinalizer[] = [], stagedIds: string[] = [];
	let disposed = false;
	const request = { store, blob, sourceId: 'camera', sampleRate: 48000, reference: { id: 'media', kind: 'video' as const, name: 'camera.webm', path: 'camera.webm' },
		signal: new AbortController().signal, assertCurrent: () => undefined, preflightStorage: async () => undefined, finalizers, stagedIds };
	const ports = { probe: async () => probe, extract: async () => ({ metadata: { width: 320, height: 180, durationSeconds: 0.2 }, dispose: () => { disposed = true; } }) };
	return { request, ports, store, finalizers, stagedIds, disposed: () => disposed };
}

for (const [sourceOut, recordOut, mediaOffset, expected, code] of [
	['01:00:00:01', '00:00:10:03', false, [[2, 1, 0, 1]], 'edl.clip-source-extent-converted'],
	['01:00:00:06', '00:00:10:08', false, [[2, 5, 0, 4]], 'edl.clip-source-extent-converted'],
	['01:00:00:00', '00:00:10:02', false, [], 'edl.clip-out-of-range'],
	['00:59:59:24', '00:00:10:01', true, [[0, 1, 0, 1]], null],
] as const) test(`EDL picture projects tape out ${sourceOut} with a media-relative offset of ${mediaOffset}`, async () => {
	const value = await fixture({ startTimecode: { negative: false, hours: 1, minutes: 0, seconds: 0, frames: 0, dropFrame: false } });
	const edl = ['* FPS: 25/1', `001 CAMERA V C 00:59:59:23 ${sourceOut} 00:00:10:00 ${recordOut}`, '* SOURCE FILE: camera.webm',
		...(mediaOffset ? ['* SCAPE SOURCE OFFSET: 0/1'] : [])].join('\n');
	const document = parseTimelineInterchange('camera.edl', edl);
	const reference = document.media[0];
	const staged = await stageTimelineInterchangeVideo({ ...value.request, reference }, value.ports);
	assert.ok(staged);
	try {
		let next = 0;
		const plan = buildTimelineInterchangeProject(document, { createStableId: prefix => `${prefix}-${++next}`, media: new Map([[reference.id, staged]]) });
		const project = createCurrentAudioEditorProject(plan.project);
		assert.deepEqual(project.clips.map(clip => [clip.sequenceStartFrame, clip.sequenceFrameCount, clip.sourceInFrame, clip.sourceFrameCount]), expected);
		assert.deepEqual(plan.report.items.filter(item => item.severity !== 'info').map(item => item.code), code ? [code] : []);
	} finally { for (const finalize of value.finalizers) await finalize(false); }
});

test('interchange video stages original bytes with digest-bound native VFR timing and maps source trims through its index', async () => {
	const fixtureValue = await fixture();
	const source = await stageTimelineInterchangeVideo(fixtureValue.request, fixtureValue.ports);
	assert.ok(source);
	assert.equal(source.contentHash, undefined);
	assert.match(String(source.contentSha256), /^[a-f\d]{64}$/u);
	assert.deepEqual(source.frameRate, { num: 25, den: 1 });
	assert.equal(source.sourceFrameCount, 4);
	assert.equal(source.sampleFrameCount, 9600);
	assert.deepEqual(fixtureValue.stagedIds, ['camera']);
	assert.equal(fixtureValue.disposed(), true);
	assert.ok(registeredVideoTimingIndex(source));
	const document: TimelineInterchangeDocument = { format: 'otio', title: 'Camera', sampleRate: 48000, rate: { num: 25, den: 1 }, dropFrame: false, startFrameCount: 0,
		issues: [], media: [fixtureValue.request.reference], tracks: [{ id: 'video', name: 'Video', kind: 'video', clips: [{ id: 'clip', name: 'Cut', mediaId: 'media', start: { num: 0, den: 1 }, sourceStart: { num: 1, den: 10 }, duration: { num: 1, den: 10 } }] }] };
	let next = 0;
	const project = createCurrentAudioEditorProject(buildTimelineInterchangeProject(document, { createStableId: prefix => `${prefix}-${++next}`, media: new Map([['media', source]]) }).project);
	assert.equal(project.clips[0]?.sourceInFrame, 2);
	assert.equal(project.clips[0]?.sourceFrameCount, 2);
	const extended = { ...document, tracks: document.tracks.map(track => ({ ...track, clips: track.clips.map(clip => ({ ...clip, duration: { num: 1, den: 5 } })) })) };
	const cropped = buildTimelineInterchangeProject(extended, { createStableId: prefix => `${prefix}-${++next}`, media: new Map([['media', source]]) });
	assert.equal(createCurrentAudioEditorProject(cropped.project).clips[0]?.sequenceFrameCount, 3);
	assert.ok(cropped.report.items.some(item => item.code === 'otio.clip-source-extent-converted'));
	for (const finalize of fixtureValue.finalizers) await finalize(true);
	assert.equal(registeredVideoTimingIndex(source), undefined);
	assert.equal(fixtureValue.store.assets.size, 2);
});

test('rollback releases the staging timing lease and removes only the newly published timing asset', async () => {
	const value = await fixture();
	const source = await stageTimelineInterchangeVideo(value.request, value.ports);
	assert.ok(source);
	for (const finalize of value.finalizers) await finalize(false);
	assert.equal(registeredVideoTimingIndex(source), undefined);
	assert.deepEqual([...value.store.assets.keys()], ['camera']);
});

for (const [probeReportsClock, authoredFrameDuration, expectedHours] of [
	[false, '1/25s', 1], [true, '1/25s', 2], [false, '1/50s', null],
] as const) test(`FCPXML camera clock on a staged ${authoredFrameDuration} companion with probe clock=${probeReportsClock}`, async () => {
	const value = await fixture();
	const document = parseTimelineInterchange('Camera.fcpxml', `<fcpxml version="1.10"><resources>
		<format id="programme" frameDuration="1/25s" width="320" height="180"/>
		<format id="camera" frameDuration="${authoredFrameDuration}" width="320" height="180"/>
		<asset id="asset" name="Camera.mov" format="camera" start="3600s" duration="1/5s" hasVideo="1">
			<media-rep kind="original-media" src="file:///camera/Camera.mov"/>
		</asset></resources><library><event name="Rushes"><project name="Cut"><sequence format="programme">
		<spine><asset-clip ref="asset" offset="0s" start="90001/25s" duration="1/25s" tcFormat="NDF"/></spine>
		</sequence></project></event></library></fcpxml>`);
	const reference = document.media[0];
	const staged = await stageTimelineInterchangeVideo({ ...value.request, reference }, value.ports);
	assert.ok(staged);
	try {
		const observed = probeReportsClock ? { ...staged, characteristics: { startTimecode: {
			negative: false, hours: 2, minutes: 0, seconds: 0, frames: 0, dropFrame: false,
		} } } : staged;
		let next = 0;
		const plan = buildTimelineInterchangeProject(document, { createStableId: prefix => `${prefix}-${++next}`, media: new Map([[reference.id, observed]]) });
		const project = createCurrentAudioEditorProject(plan.project);
		const source = project.sources[0];
		assert.ok(source.kind === 'video');
		const { characteristics } = source;
		const startTimecode = characteristics && typeof characteristics === 'object' && 'startTimecode' in characteristics
			? characteristics.startTimecode : null;
		if (startTimecode != null) assert.ok(typeof startTimecode === 'object' && 'hours' in startTimecode);
		assert.equal(startTimecode?.hours ?? null, expectedHours);
		assert.equal(project.clips[0]?.sourceInFrame, 1);
		assert.equal(project.clips[0]?.sequenceFrameCount, 1);
	} finally { for (const finalize of value.finalizers) await finalize(false); }
});

test('unavailable exact video timing retains an offline reference without publishing guessed video', async () => {
	const value = await fixture();
	const fallback = await probeVideoTiming(value.request.blob);
	const source = await stageTimelineInterchangeVideo(value.request, { ...value.ports, probe: async () => fallback });
	assert.equal(source, null);
	assert.equal(value.store.assets.size, 0);
	assert.equal(value.finalizers.length, 0);
});

void test('many imported edits from one VFR source share its validated timing view', async () => {
	const value = await fixture();
	const source = await stageTimelineInterchangeVideo(value.request, value.ports);
	assert.ok(source);
	const timingAsset = source.timingAsset;
	assert.ok(typeof timingAsset === 'object' && timingAsset !== null);
	try {
		const verify = (count: number) => {
			let timingAssetReads = 0;
			// Each import starts with an unverified reference to the same immutable timing asset.
			const media = new Map([['media', { ...source, timingAsset: new Proxy(timingAsset, {
				get(target, key, receiver) { timingAssetReads++; return Reflect.get(target, key, receiver) as unknown; },
			}) }]]);
			const clips = createFixtureArray(count, (index) => ({ id: `cut-${index}`, name: 'Cut', mediaId: 'media',
				start: { num: index, den: 1 }, sourceStart: { num: 1, den: 10 }, duration: { num: 1, den: 10 } }));
			const document: TimelineInterchangeDocument = { format: 'otio', title: 'Camera', sampleRate: 48_000,
				rate: { num: 25, den: 1 }, dropFrame: false, startFrameCount: 0, issues: [], media: [value.request.reference],
				tracks: [{ id: 'video', name: 'Video', kind: 'video', clips }] };
			let next = 0;
			const plan = buildTimelineInterchangeProject(document, { createStableId: prefix => `${prefix}-${++next}`, media });
			assert.ok(Array.isArray(plan.project.clips));
			assert.deepEqual(plan.project.clips.map((clip: unknown) => {
				assert.ok(clip && typeof clip === 'object');
				return ['sequenceStartFrame', 'sequenceFrameCount', 'sourceInFrame', 'sourceFrameCount']
					.map(field => Reflect.get(clip, field) as unknown);
			}), createFixtureArray(count, index => [index * 25, 3, 2, 2]));
			return timingAssetReads;
		};
		const readsForOneEdit = verify(1);
		assert.ok(readsForOneEdit > 0);
		assert.equal(verify(20), readsForOneEdit);
	} finally { for (const finalize of value.finalizers) await finalize(false); }
});
