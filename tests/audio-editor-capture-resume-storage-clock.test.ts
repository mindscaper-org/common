/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import { createCaptureRuntimeAvailability } from '../src/common/editor/framescaper-capture-domain.ts';
import { createFramescaperCapturePauseActions } from '../src/common/editor/controller/capture/internal/framescaper-capture-pause-actions.ts';
import { createFramescaperCaptureActiveTimeClock } from '../src/common/editor/controller/capture/internal/framescaper-capture-active-time-clock.ts';
import { createFramescaperCaptureClockJournal } from '../src/common/editor/controller/capture/internal/framescaper-capture-clock-journal.ts';
import { createFramescaperCaptureStateMachine } from '../src/common/editor/controller/capture/internal/framescaper-capture-state-machine.ts';
import type { FramescaperCaptureDurableSession } from '../src/common/editor/controller/capture/framescaper-capture-session-types.ts';

const session: FramescaperCaptureDurableSession = { sessionId: 'session', sources: [{ streamId: 'camera', sourceId: 'source', role: 'camera' }],
	destination: 'both', projectFence: { schemaFamily: 'framescaper', schemaVersion: 1, projectId: 'project', baseRevision: 0, baseSha256: 'ab'.repeat(32) },
	origin: { sequenceId: 'sequence', playheadMicroseconds: 0, destination: 'both' } };

test('Resume starts encoders alongside journal publication instead of counting storage wait without media', async context => {
	const machine = createFramescaperCaptureStateMachine({ availability: createCaptureRuntimeAvailability({ status: 'available', sourceRoles: ['camera'] }) });
	const generation = machine.requestPreview(machine.issueDirectGesture(), ['camera']);
	machine.previewReady(generation, [{ sourceId: 'camera', role: 'camera' }]);
	machine.arm({ destination: 'both', countdownMs: 0 }); machine.beginCountdown(); machine.startRecording();
	let now = 1000;
	let excludedUs = -1, resumedAtMs = -1;
	let release!: () => void, entered!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const writing = new Promise<void>(resolve => { entered = resolve; });
	context.after(() => { release(); });
	const clock = createFramescaperCaptureActiveTimeClock(0);
	const actions = createFramescaperCapturePauseActions({ machine, assertActive() {}, clock: () => clock,
		session: () => session, setSession() {}, now: () => now, notify() {}, recover: async error => { throw error; },
		durable: { async recordPauseSpan(value) { entered(); await gate; return value; } },
		recorders: () => [{ format: { kind: 'encoded-media', mimeType: 'video/webm' }, start() {},
			pause() { return true; }, resume(value = 0) { resumedAtMs = now; excludedUs = value; return true; }, stop() {}, dispose() {} }],
	});
	await actions.pause(); now = 2000; const resuming = actions.resume(); await writing;
	await waitForImmediate();
	const startedBeforePublication = resumedAtMs; now = 5000; release(); await resuming;
	assert.deepEqual({ startedBeforePublication, activeMs: clock.snapshot(now).activeTimeMs, excludedUs },
		{ startedBeforePublication: 2000, activeMs: 4000, excludedUs: 1_000_000 });
});

test('pause journal and recorder use the same microsecond boundary even for short pauses', async () => {
	const spans: Array<Readonly<{ startMicroseconds: number; endMicroseconds: number }>> = [];
	const clock = createFramescaperCaptureActiveTimeClock(0);
	const journal = createFramescaperCaptureClockJournal({
		async recordPauseSpan(value, span) { spans.push(span); return value; },
	}, () => undefined);
	clock.pause(1.0001);
	const sameBoundary = journal.resume(clock, session, 1.0002);
	await sameBoundary.settled;
	assert.equal(sameBoundary.excludedPauseUs, 0);
	assert.deepEqual(spans, []);

	clock.pause(2.0004);
	const crossedBoundary = journal.resume(clock, session, 2.0006);
	await crossedBoundary.settled;
	assert.equal(crossedBoundary.excludedPauseUs, 1);
	assert.deepEqual(spans, [{ startMicroseconds: 2_000, endMicroseconds: 2_001 }]);
});
