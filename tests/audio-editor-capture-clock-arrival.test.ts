/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFramescaperCaptureActiveTimeClock } from '../src/common/editor/controller/capture/internal/framescaper-capture-active-time-clock.ts';

test('late packet arrivals project through completed/current pauses without rewinding lifecycle observations', () => {
	const clock = createFramescaperCaptureActiveTimeClock(100);
	clock.pause(1100); clock.resume(2100); clock.snapshot(3100);
	assert.deepEqual([600, 1600, 2600].map(at => clock.activeTimeUsAt(at)), [500000, 1000000, 1500000]);
	clock.pause(4100);
	assert.equal(clock.activeTimeUsAt(4600), 3000000);
	clock.stop(5100);
	assert.equal(clock.activeTimeUsAt(5900), 3000000);
	assert.equal(clock.snapshot(5100).activeTimeUs, 3000000);
});

test('a packet received during initialization does not count the journaled setup span as media time', () => {
	const clock = createFramescaperCaptureActiveTimeClock(100, true);
	clock.resume(3100);
	assert.equal(clock.activeTimeUsAt(2000), 0);
	assert.equal(clock.activeTimeUsAt(3200), 100000);
});

test('capture snapshots reuse immutable pause history until another pause closes', () => {
	const clock = createFramescaperCaptureActiveTimeClock(0);
	clock.pause(10);
	const first = clock.resume(20).pauseSpans;
	assert.equal(clock.snapshot(30).pauseSpans, first);
	assert.equal(clock.pause(40).pauseSpans, first);
	const second = clock.resume(55).pauseSpans;
	assert.equal(first.length, 1);
	assert.equal(second.length, 2);
	assert.ok(Object.isFrozen(second));
	assert.ok(second.every(Object.isFrozen));
	assert.equal(clock.snapshot(60).pauseSpans, second);
});

test('arbitrary delayed packet positions match a many-pause audio timeline', () => {
	const clock = createFramescaperCaptureActiveTimeClock(0);
	for (let cycle = 0; cycle < 128; cycle += 1) {
		clock.pause(cycle * 15 + 10);
		clock.resume(cycle * 15 + 15);
	}
	clock.stop(128 * 15 + 10);
	for (let step = 0; step < 1_932; step += 1) {
		const at = (step * 43) % 1_933;
		const clamped = Math.min(at, 128 * 15 + 10);
		const expectedActiveMs = Math.floor(clamped / 15) * 10 + Math.min(clamped % 15, 10);
		assert.equal(clock.activeTimeUsAt(at), expectedActiveMs * 1_000);
	}
});
