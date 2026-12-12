/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createWebVcrCroppedVideoTrack } from '../src/common/editor/controller/capture/internal/web-vcr/web-vcr-video-frame-crop.ts';
import { deferred } from './helpers/async-test-control.ts';

test('Web VCR crops before encoding, freezes first-frame geometry, and closes every frame', async () => {
	const inputs = [frame(1_921, 1_081, 0), frame(1_921, 1_081, 33_333)];
	const outputOptions: unknown[] = [];
	const outputs: Array<{ closeCount: number }> = [];
	let stopped = 0;
	const cropped = createWebVcrCroppedVideoTrack({
		source: { kind: 'video', stop() {} },
		crop: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
		runtime: {
			MediaStreamTrackProcessor: class {
				readable = { getReader: () => reader(inputs) };
			},
			MediaStreamTrackGenerator: class {
				kind = 'video';
				writable = { getWriter: () => writer() };
				stop() { stopped += 1; }
			},
			VideoFrame: class {
				codedWidth = 0; codedHeight = 0; timestamp = 0; closeCount = 0;
				constructor(_source: unknown, options: unknown) { outputOptions.push(options); outputs.push(this); }
				close() { this.closeCount += 1; }
			},
		},
		onError(error) { throw error; },
	});

	assert.deepEqual(await cropped.firstFrame, {
		inputSize: { width: 1_921, height: 1_081 },
		outputSize: { width: 962, height: 542 },
	});
	await new Promise<void>((resolve) => { setImmediate(resolve); });
	assert.equal(inputs.every(({ closeCount }) => closeCount === 1), true);
	assert.equal(outputs.every(({ closeCount }) => closeCount === 1), true);
	assert.deepEqual(outputOptions, [
		{ visibleRect: { x: 192, y: 108, width: 962, height: 542 }, displayWidth: 962, displayHeight: 542, timestamp: 0 },
		{ visibleRect: { x: 192, y: 108, width: 962, height: 542 }, displayWidth: 962, displayHeight: 542, timestamp: 33_333 },
	]);
	await cropped.dispose();
	assert.equal(stopped, 1);
});

test('Web VCR crop pipeline reports capture-surface drift and rejects first-frame failure', async () => {
	const failures: unknown[] = [];
	const cropped = createWebVcrCroppedVideoTrack({
		source: { kind: 'video', stop() {} }, crop: { x: 0, y: 0, width: 1, height: 1 },
		runtime: runtime([frame(1_280, 720, 0), frame(1_920, 1_080, 1)]),
		onError: (error) => { failures.push(error); },
	});
	await cropped.firstFrame;
	await new Promise<void>((resolve) => { setImmediate(resolve); });
	assert.match(String(failures[0]), /dimensions changed/iu);
	await cropped.dispose();

	const empty = createWebVcrCroppedVideoTrack({
		source: { kind: 'video', stop() {} }, crop: { x: 0, y: 0, width: 1, height: 1 },
		runtime: runtime([]), onError() {},
	});
	await assert.rejects(empty.firstFrame, /before the first/iu);
	await empty.dispose();
});

test('Web VCR crops the visible picture when native frame storage includes padding', async () => {
	const input = [
		{ ...frame(1_296, 736, 0), visibleRect: { x: 4, y: 2, width: 1_280, height: 720 } },
		{ ...frame(1_312, 736, 1), visibleRect: { x: 8, y: 2, width: 1_280, height: 720 } },
	];
	const process = runtime(input);
	const rectangles: unknown[] = [];
	const cropped = createWebVcrCroppedVideoTrack({
		source: { kind: 'video', stop() {} }, crop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
		runtime: {
			...process,
			VideoFrame: class extends process.VideoFrame {
				constructor(_source: unknown, options: { visibleRect: unknown }) {
					super();
					rectangles.push(options.visibleRect);
				}
			},
		},
		onError() {},
	});

	try {
		assert.deepEqual(await cropped.firstFrame, { inputSize: { width: 1_280, height: 720 }, outputSize: { width: 640, height: 360 } });
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(rectangles, [
			{ x: 324, y: 182, width: 640, height: 360 },
			{ x: 328, y: 182, width: 640, height: 360 },
		]);
	} finally { await cropped.dispose(); }
});

test('Web VCR freezes pixel geometry before writing subsequent frames', async () => {
	const crop = { x: 0, y: 0, width: 0.5, height: 1 };
	const frames = [frame(1_280, 720, 0), frame(1_280, 720, 1)];
	const rectangles: unknown[] = [];
	const process = runtime(frames);
	const cropped = createWebVcrCroppedVideoTrack({
		source: { kind: 'video', stop() {} }, crop, onError() {},
		runtime: {
			...process,
			MediaStreamTrackGenerator: class {
				kind = 'video';
				writable = { getWriter: () => ({ ...writer(), write() { crop.x = 0.5; } }) };
				stop() {}
			},
			VideoFrame: class extends process.VideoFrame {
				constructor(_source: unknown, options: { visibleRect: unknown }) {
					super();
					rectangles.push(options.visibleRect);
				}
			},
		},
	});

	await cropped.firstFrame;
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(rectangles, [
		{ x: 0, y: 0, width: 640, height: 720 },
		{ x: 0, y: 0, width: 640, height: 720 },
	]);
	await cropped.dispose();
});

test('Web VCR reports native video ending after the first frame', async () => {
	const failures: unknown[] = [];
	const cropped = createWebVcrCroppedVideoTrack({
		source: { kind: 'video', stop() {} }, crop: { x: 0, y: 0, width: 1, height: 1 },
		runtime: runtime([frame(1_280, 720, 0)]),
		onError: (error) => { failures.push(error); },
	});
	await cropped.firstFrame;
	await new Promise<void>((resolve) => setImmediate(resolve));
	await cropped.dispose();
	assert.equal(failures.length, 1);
	assert.match(String(failures[0]), /ended unexpectedly/u);
});

test('Web VCR discards video that arrives after crop disposal starts', async () => {
	const incoming = deferred<{ done: false; value: ReturnType<typeof frame> }>();
	const input = frame(1_280, 720, 0);
	let writes = 0;
	const cropped = createWebVcrCroppedVideoTrack({
		source: { kind: 'video', stop() {} }, crop: { x: 0, y: 0, width: 1, height: 1 },
		runtime: {
			...runtime([]),
			MediaStreamTrackProcessor: class {
				readable = { getReader: () => ({ ...reader([]), read: () => incoming.promise }) };
			},
			MediaStreamTrackGenerator: class {
				kind = 'video';
				writable = { getWriter: () => ({ ...writer(), write() { writes += 1; } }) };
				stop() {}
			},
		},
		onError() {},
	});
	const aborted = assert.rejects(cropped.firstFrame, { name: 'AbortError' });
	const disposing = cropped.dispose();
	incoming.resolve({ done: false, value: input });
	await disposing;
	assert.equal(writes, 0);
	assert.equal(input.closeCount, 1);
	await aborted;
});

test('Web VCR releases the reader and generator if writer acquisition fails', async () => {
	const failure = new Error('writer acquisition failed');
	let cancels = 0;
	let releases = 0;
	let stops = 0;
	assert.throws(() => createWebVcrCroppedVideoTrack({
		source: { kind: 'video', stop() {} }, crop: { x: 0, y: 0, width: 1, height: 1 },
		runtime: {
			...runtime([]),
			MediaStreamTrackProcessor: class {
				readable = { getReader: () => ({
					...reader([]),
					async cancel() { cancels += 1; },
					releaseLock() { releases += 1; },
				}) };
			},
			MediaStreamTrackGenerator: class {
				kind = 'video';
				writable = { getWriter() { throw failure; } };
				stop() { stops += 1; }
			},
		},
		onError() {},
	}), failure);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual({ cancels, releases, stops }, { cancels: 1, releases: 1, stops: 1 });
});

function frame(codedWidth: number, codedHeight: number, timestamp: number) {
	return { codedWidth, codedHeight, timestamp, closeCount: 0, close() { this.closeCount += 1; } };
}

function reader(values: ReturnType<typeof frame>[]) {
	return {
		async read() { const value = values.shift(); return value ? { done: false, value } : { done: true }; },
		async cancel() {}, releaseLock() {},
	};
}

function writer() {
	return { async write() {}, async close() {}, async abort() {}, releaseLock() {} };
}

function runtime(values: ReturnType<typeof frame>[]) {
	return {
		MediaStreamTrackProcessor: class { readable = { getReader: () => reader(values) }; },
		MediaStreamTrackGenerator: class { kind = 'video'; writable = { getWriter: writer }; stop() {} },
		VideoFrame: class {
			codedWidth = 0; codedHeight = 0; timestamp = 0;
			constructor() {} close() {}
		},
	};
}
