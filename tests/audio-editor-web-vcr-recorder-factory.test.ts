/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createWebVcrRecorderFactory } from '../src/common/editor/controller/capture/internal/web-vcr/web-vcr-recorder-factory.ts';
import { createFramescaperCaptureSessionService } from '../src/common/editor/controller/capture/internal/framescaper-capture-session-service.ts';
import { createFramescaperCaptureOriginGuard } from '../src/common/editor/controller/capture/framescaper-capture-origin-guard.ts';
import { deferred, remainsPending } from './helpers/async-test-control.ts';

test('Web VCR recorder exposes only the frozen cropped track to the 8A encoder', async () => {
	const rawTrack = { kind: 'video', stop() {} };
	const croppedTrack = { kind: 'video', stop() {} };
	let encodedTrack: unknown = null;
	let cropDisposals = 0;
	let dimensions: unknown = null;
	const factory = createWebVcrRecorderFactory({
		base(request) {
			encodedTrack = request.source.track;
			return recorder();
		},
		frozenCrop: () => ({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }),
		openCrop(request) {
			assert.equal(request.source, rawTrack);
			assert.deepEqual(request.crop, { x: 0.25, y: 0.25, width: 0.5, height: 0.5 });
			return {
				track: croppedTrack,
				firstFrame: Promise.resolve({
					inputSize: { width: 1_920, height: 1_080 },
					outputSize: { width: 960, height: 540 },
				}),
				async dispose() { cropDisposals += 1; },
			};
		},
		createStream: (tracks) => ({
			getTracks: () => tracks, getVideoTracks: () => tracks, getAudioTracks: () => [],
		}),
		onDimensions: (value) => { dimensions = value; },
	});
	const result = await factory(request(rawTrack));

	assert.equal(encodedTrack, croppedTrack);
	assert.deepEqual(dimensions, {
		inputSize: { width: 1_920, height: 1_080 }, outputSize: { width: 960, height: 540 },
	});
	await result.stop();
	await result.stop();
	await result.dispose();
	await result.dispose();
	assert.equal(cropDisposals, 1, 'stop and dispose share one crop teardown');
});

test('Web VCR page audio uses the unchanged 8A audio recorder path', async () => {
	const track = { kind: 'audio', stop() {} };
	let openedCrop = false;
	const factory = createWebVcrRecorderFactory({
		base: (value) => { assert.equal(value.source.track, track); return recorder(); },
		frozenCrop: () => ({ x: 0, y: 0, width: 1, height: 1 }),
		openCrop() { openedCrop = true; throw new Error('not reached'); },
		createStream: () => { throw new Error('not reached'); },
	});
	await factory(request(track, 'system-audio'));
	assert.equal(openedCrop, false);
});

test('Web VCR refuses a first-frame geometry mismatch before constructing the encoder', async () => {
	const rawTrack = { kind: 'video', stop() {} };
	let constructed = false;
	let cropDisposals = 0;
	const factory = createWebVcrRecorderFactory({
		base: () => { constructed = true; return recorder(); },
		frozenCrop: () => ({ x: 0, y: 0, width: 1, height: 1 }),
		openCrop: () => ({
			track: rawTrack,
			firstFrame: Promise.resolve({
				inputSize: { width: 1_280, height: 720 }, outputSize: { width: 1_280, height: 720 },
			}),
			async dispose() { cropDisposals += 1; },
		}),
		createStream: (tracks) => ({
			getTracks: () => tracks, getVideoTracks: () => tracks, getAudioTracks: () => [],
		}),
		onDimensions: () => { throw new Error('frozen surface mismatch'); },
	});
	await assert.rejects(async () => factory(request(rawTrack)), /surface mismatch/iu);
	assert.equal(constructed, false);
	assert.equal(cropDisposals, 1);
});

test('Stop during Web VCR startup releases a crop that has not emitted its first frame', async () => {
	const cropStarted = deferred<void>();
	const frame = deferred<{ inputSize: { width: number; height: number }; outputSize: { width: number; height: number } }>();
	const rawTrack = { kind: 'video', stop() {} }, source = request(rawTrack).source;
	let cropDisposals = 0, encoderStarts = 0, spoolStarts = 0, leaseDisposals = 0;
	const factory = createWebVcrRecorderFactory({
		base() { encoderStarts++; return recorder(); },
		frozenCrop: () => ({ x: 0, y: 0, width: 1, height: 1 }),
		openCrop() {
			cropStarted.resolve();
			return { track: rawTrack, firstFrame: frame.promise, async dispose() { cropDisposals++; } };
		},
		createStream: tracks => ({ getTracks: () => tracks, getVideoTracks: () => tracks, getAudioTracks: () => [] }),
	});
	const service = createFramescaperCaptureSessionService({
		enabled: true, embedded: false, originGuard: createFramescaperCaptureOriginGuard(),
		sourcePort: {
			async probe() { return { status: 'available', sourceRoles: ['display'] }; },
			async enumerate() { return { devices: [] }; },
			async openPreview() { return { sources: [source], async dispose() { leaseDisposals++; } }; },
		},
		captureOrigin: () => ({
			projectFence: { schemaFamily: 'framescaper', schemaVersion: 1, projectId: 'frames', baseRevision: 0, baseSha256: 'ab'.repeat(32) },
			origin: { sequenceId: 'main', playheadMicroseconds: 0, destination: 'both' },
		}),
		durable: {
			async prepare(value) { spoolStarts++; return value; }, async append(value) { return value; },
			async recordPauseSpan(value) { return value; }, async seal(value) { return value; },
			async discard() {}, async findRecovery() { return null; },
		},
		createRecorder: factory, finalize() {}, waitCountdown: async () => undefined,
	});
	await service.initialize();
	await service.actions.requestPreview(['display']);
	service.actions.arm({ destination: 'both', countdownMs: 0 });
	const starting = service.actions.start();
	await Promise.race([cropStarted.promise, starting.then(() => assert.fail('The crop was never opened.'))]);
	const stopped = Promise.all([starting, service.actions.stop()]);
	try {
		assert.equal(await remainsPending(stopped), false);
		assert.equal(service.snapshot.phase, 'inactive');
		assert.deepEqual({ cropDisposals, encoderStarts, spoolStarts, leaseDisposals }, {
			cropDisposals: 1, encoderStarts: 0, spoolStarts: 0, leaseDisposals: 1,
		});
	} finally {
		frame.resolve({ inputSize: { width: 1280, height: 720 }, outputSize: { width: 1280, height: 720 } });
		await stopped;
		await service.dispose();
	}
	assert.equal(encoderStarts, 0, 'a late cropped frame cannot open an encoder');
});

function request(track: { kind: string; stop(): void }, role: 'display' | 'system-audio' = 'display') {
	const stream = {
		getTracks: () => [track],
		getVideoTracks: () => role === 'display' ? [track] : [],
		getAudioTracks: () => role === 'system-audio' ? [track] : [],
	};
	return {
		sessionId: 'session', streamId: 'stream', sourceId: 'source', monitoring: false, inputGain: 1,
		source: { sourceId: 'source', role, track, stream, settings: {}, capabilities: {} },
		async onPacket() {}, onError() {}, onBackpressure() {},
	};
}

function recorder() {
	return {
		format: { kind: 'encoded-media' as const, mimeType: 'video/webm' },
		start() {}, pause: () => true, resume: () => true, stop() {}, dispose() {},
	};
}
