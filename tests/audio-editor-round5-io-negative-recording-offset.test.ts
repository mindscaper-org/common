/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createLegacyRecordingCaptureService } from '../src/common/editor/controller/recording/internal/legacy-recording-capture-service.ts';
import { createRoutedRecordingCaptureService } from '../src/common/editor/controller/recording/internal/routed-recording-capture-service.ts';
import { createEndingRecordingStream, createRecordingCaptureFixture, createScope } from './fixtures/recording-capture-fixture.ts';
import { recordingSourceAlignment } from '../src/common/editor/controller/recording/internal/recording-source-alignment.ts';
import type { RecordingStartOptions } from '../src/common/editor/controller/recording/recording-transaction-types.ts';

test('recording alignment combines the device clock with signed manual compensation', () => {
	for (const sampleRate of [24_000, 44_100, 48_000]) {
		const input = { sampleRate, requestedStartFrame: sampleRate, automaticLatencySeconds: 0.01,
			manualOffsetMs: -110, selection: null };
		const result = recordingSourceAlignment(input);
		assert.equal(result.recordingStartFrame, sampleRate + sampleRate / 10);
		assert.equal(result.sourceOffsetProjectFrames, 0);
		assert.equal(result.latencyFrames, -sampleRate / 10);
		assert.deepEqual(input, { sampleRate, requestedStartFrame: sampleRate, automaticLatencySeconds: 0.01,
			manualOffsetMs: -110, selection: null });
		assert.equal(Object.isFrozen(result), true);
	}
});

test('a signed punch is bounded before capture when its offset exceeds the selection', () => {
	assert.throws(() => recordingSourceAlignment({ sampleRate: 48_000, requestedStartFrame: 0,
		automaticLatencySeconds: 0, manualOffsetMs: -500, selection: { startFrame: 0, endFrame: 24_000 } }),
	/no audio inside the selected range/u);
	const compensated = recordingSourceAlignment({ sampleRate: 48_000, requestedStartFrame: 0,
		automaticLatencySeconds: 0.01, manualOffsetMs: -5, selection: { startFrame: 0, endFrame: 48_000 } });
	assert.equal(compensated.recordingStartFrame, 0);
	assert.equal(compensated.sourceOffsetProjectFrames, 240);
});

const shortSelection = { startFrame: 200, endFrame: 680 };

function createMixedOffsetCapture(offsets: Readonly<Record<string, number>>) {
	const display = createEndingRecordingStream();
	const microphone = createEndingRecordingStream();
	const fixture = createRecordingCaptureFixture({
		selection: shortSelection,
		acquireDisplay: async () => display.stream,
		acquireHardware: async () => microphone.stream,
	});
	fixture.state.recordingRouting = {
		routes: {
			'track-1': { kind: 'device', deviceId: 'mic', channelStart: 0, channelCount: 1 },
			'track-2': { kind: 'display', channelStart: 0, channelCount: 1 },
		},
		offsets,
	};
	const storageRequests: number[] = [];
	const capture = createRoutedRecordingCaptureService({ ...fixture.runtime,
		preflightStorage: async bytes => { storageRequests.push(bytes); },
	}).capture;
	return { ...fixture, capture, display, microphone, storageRequests };
}

test('ordinary recording uses the remaining assigned source when another offset misses the selection', async () => {
	const fixture = createMixedOffsetCapture({ display: -100, 'device:mic': -5 });
	assert.equal(await fixture.capture({}, createScope(() => true)), 'recording');
	assert.deepEqual(fixture.state.recordingRouteHealth, { 'track-1': 'recording', 'track-2': 'skipped' });
	assert.deepEqual(fixture.storageRequests, [48_000 * Float32Array.BYTES_PER_ELEMENT * 60]);
	assert.equal(fixture.recorderCreations(), 1);
	assert.equal(fixture.recorderOptions()?.stream, fixture.microphone.stream);
	assert.equal(fixture.writerRecords.length, 1);
	assert.deepEqual(fixture.errors, []);
	const [entry] = fixture.state.recordingEntries ?? [];
	assert.equal(entry?.trackId, 'track-1');
	assert.equal(entry.recordingStartFrame, 440);
	assert.deepEqual(entry.selection, { startFrame: 440, endFrame: 680 });
	const [schedule] = fixture.recorderStartOptions;
	assert.ok(schedule?.startFrame !== undefined);
	assert.equal(schedule.stopFrame, schedule.startFrame + 240);
	fixture.display.end();
	assert.equal(fixture.state.recordingFatalError, null);
	assert.equal(fixture.finalizeCalls(), 0);
});

for (const [mode, offsets, options] of [
	['all ordinary routes', { display: -100, 'device:mic': -100 }, {}],
	['exact punch', { display: -100 }, { punch: {
		startFrame: shortSelection.startFrame, selection: shortSelection, trackIds: ['track-1', 'track-2'],
	} }],
	['timed recording', { 'device:mic': -100 }, { timedStartTimeMs: 2_000, timedEndTimeMs: 3_000 }],
] as const satisfies readonly (readonly [string, Readonly<Record<string, number>>, RecordingStartOptions])[]) {
	test(`${mode} still reports the offset error when the requested recording cannot start`, async () => {
		const fixture = createMixedOffsetCapture(offsets);
		await assert.rejects(fixture.capture(options, createScope(() => true)), /no audio inside the selected range/u);
		assert.equal(fixture.recorderCreations(), 0);
		assert.equal(fixture.writerRecords.length, 0);
		assert.deepEqual(fixture.storageRequests, []);
		assert.equal(fixture.releases(), 1);
	});
}

test('recording without a range reads the playhead after storage preparation', async () => {
	const fixture = createRecordingCaptureFixture();
	fixture.state.recordingRouting = {
		routes: { 'track-1': { kind: 'device', deviceId: 'mic', channelStart: 0, channelCount: 1 } }, offsets: {},
	};
	let playhead = 100;
	const { capture } = createRoutedRecordingCaptureService({ ...fixture.runtime,
		engine: { ...fixture.runtime.engine, getPositionFrames: () => playhead },
		preflightStorage: async () => { playhead = 240; },
	});
	await capture({}, createScope(() => true));
	assert.equal(fixture.state.recordingEntries?.[0]?.recordingStartFrame, 240);
});

for (const routed of [false, true]) {
	const owner = routed ? 'routed' : 'default';
	test(`${owner} capture applies exact signed compensation to each independently reported device latency`, async () => {
		const starts: number[] = [];
		for (const [offset, automaticLatency] of [[-500, 0.02], [-400, 0.02], [-400, 0.028]] as const) {
			const fixture = createRecordingCaptureFixture();
			fixture.state.latencyOffsetMs = offset;
			if (routed) fixture.state.recordingRouting = {
				routes: { 'track-1': { kind: 'device', deviceId: 'mic', channelStart: 0, channelCount: 1 } }, offsets: {},
			};
			const runtime = { ...fixture.runtime, engine: { ...fixture.runtime.engine,
				getAudioContext: async () => ({ ...await fixture.runtime.engine.getAudioContext(),
					baseLatency: 0.008, outputLatency: automaticLatency - 0.008 }),
			} };
			const service = routed ? createRoutedRecordingCaptureService(runtime)
				: createLegacyRecordingCaptureService(runtime);
			await service.capture({ trackId: 'track-1' }, createScope(() => true));
			const start = routed ? fixture.state.recordingEntries?.[0]?.recordingStartFrame
				: fixture.state.recordingStartFrame;
			const skip = routed ? fixture.state.recordingEntries?.[0]?.sourceOffsetFrames
				: fixture.state.recordingSourceOffsetFrames;
			assert.equal(start, 100 + Math.round((-offset / 1_000 - automaticLatency) * 48_000));
			assert.equal(skip, 0);
			assert.ok(start !== undefined);
			starts.push(start);
		}
		assert.equal(starts[0]! - starts[1]!, 4_800);
		assert.equal(starts[0]! - starts[2]!, 5_184);
	});
	for (const offset of [-500, -400, 0, 500]) {
		test(`${owner} capture preserves signed ${offset} ms alignment`, async () => {
			const fixture = createRecordingCaptureFixture();
			fixture.state.latencyOffsetMs = offset;
			if (routed) fixture.state.recordingRouting = {
				routes: { 'track-1': { kind: 'device', deviceId: 'mic', channelStart: 0, channelCount: 1 } }, offsets: {},
			};
			const service = routed ? createRoutedRecordingCaptureService(fixture.runtime)
				: createLegacyRecordingCaptureService(fixture.runtime);
			await service.capture({ trackId: 'track-1' }, createScope(() => true));
			const start = routed ? fixture.state.recordingEntries?.[0]?.recordingStartFrame
				: fixture.state.recordingStartFrame;
			const skip = routed ? fixture.state.recordingEntries?.[0]?.sourceOffsetFrames
				: fixture.state.recordingSourceOffsetFrames;
			assert.equal(start, Math.max(0, 100 - offset * 48));
			assert.equal(skip, Math.max(0, offset * 48 - 100));
		});
	}
	for (const offset of [-500, 500]) {
		test(`${owner} signed ${offset} ms punch retains its original end`, async () => {
			const fixture = createRecordingCaptureFixture({ selection: { startFrame: 20, endFrame: 48_020 } });
			fixture.state.latencyOffsetMs = offset;
			if (routed) fixture.state.recordingRouting = {
				routes: { 'track-1': { kind: 'device', deviceId: 'mic', channelStart: 0, channelCount: 1 } }, offsets: {},
			};
			const service = routed ? createRoutedRecordingCaptureService(fixture.runtime)
				: createLegacyRecordingCaptureService(fixture.runtime);
			await service.capture({ trackId: 'track-1' }, createScope(() => true));
			const entry = fixture.state.recordingEntries?.[0];
			const start = routed ? entry?.recordingStartFrame : fixture.state.recordingStartFrame;
			const selection = routed ? entry?.selection : fixture.state.recordingSelection;
			assert.equal(start, offset < 0 ? 24_020 : 20);
			assert.deepEqual(selection, { startFrame: start, endFrame: 48_020 });
			const schedule = fixture.recorderStartOptions[0];
			assert.ok(schedule);
			assert.equal(typeof schedule.startFrame, 'number');
			assert.equal(typeof schedule.stopFrame, 'number');
			assert.ok(schedule.startFrame !== undefined && schedule.stopFrame !== undefined);
			assert.equal(schedule.stopFrame - schedule.startFrame, offset < 0 ? 24_000 : 72_000);
		});
	}
}
