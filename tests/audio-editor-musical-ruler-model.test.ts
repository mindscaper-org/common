/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createMonotonicBeatFrameProjector } from '../src/common/editor/monotonic-tempo-projector.ts';
import { secondsToSampleFrame } from '../src/common/editor/timeline-time.ts';
import {
	createMusicalRulerTicks,
	usesMusicalMapRuler,
} from '../src/common/editor/ui/timeline/musical-ruler-model.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const TEMPO_MAP = {
	mode: 'musical' as const,
	events: [
		{ id: 'tempo-0', beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 } },
		{ id: 'tempo-1', beat: { num: 4, den: 1 }, bpm: { num: 60, den: 1 } },
	],
};

const SIGNATURE_MAP = {
	events: [
		{ id: 'signature-0', bar: 0, numerator: 4, denominator: 4 },
		{ id: 'signature-1', bar: 1, numerator: 3, denominator: 4 },
	],
};

test('monotonic projection reads the original tempo facts once across all ticks', () => {
	for (const mode of ['musical', 'sampleLocked'] as const) {
		let beatReads = 0;
		const secondBeat = { num: 4, den: 1 };
		const events = [{
			get beat() { beatReads++; return { num: 0, den: 1 }; }, bpm: { num: 120, den: 1 }, samplePosition: secondsToSampleFrame(0, 48_000),
		}, {
			get beat() { beatReads++; return secondBeat; }, bpm: { num: 60, den: 1 }, samplePosition: secondsToSampleFrame(2, 48_000),
		}];
		const projectBeat = createMonotonicBeatFrameProjector({ mode, events }, 48_000);
		for (let tick = 0; tick < 96; tick++) assert.equal(projectBeat(tick / 32), tick * 750);
		assert.equal(beatReads, 2);
		secondBeat.num = 8;
		assert.equal(projectBeat(4.5), 120_000);
		assert.equal(beatReads, 2);
	}
});

test('a failed monotonic projection leaves the previous tempo cursor available', () => {
	const projectBeat = createMonotonicBeatFrameProjector(TEMPO_MAP, 48_000);
	assert.equal(projectBeat(1), 24_000);
	assert.throws(() => projectBeat(Number.MAX_SAFE_INTEGER), /outside the safe integer range/u);
	assert.equal(projectBeat(2), 48_000);
	assert.equal(projectBeat(5), 144_000);
	assert.throws(() => projectBeat(4), /cannot move backwards/u);
});

test('extreme zoom-out keeps the ruler aligned at the session origin', () => {
	for (const pixelsPerFrame of [1e-26, Number.MIN_VALUE]) {
		const viewport = { tempoMap: TEMPO_MAP, signatureMap: SIGNATURE_MAP,
			sampleRate: 48_000, endFrame: 96_000, pixelsPerFrame };
		assert.deepEqual(createMusicalRulerTicks({ ...viewport, startFrame: 0 }), [
			{ frame: 0, bar: 0, beat: 0, major: true, label: '1' },
		]);
		assert.deepEqual(createMusicalRulerTicks({ ...viewport, startFrame: 1 }), []);
	}
});

test('a viewport at the last safe frame skips pulses beyond the frame domain', () => {
	const endFrame = Number.MAX_SAFE_INTEGER;
	const ticks = createMusicalRulerTicks({
		tempoMap: { mode: 'musical', events: [{ beat: { num: 0, den: 1 }, bpm: { num: 60, den: 1 } }] },
		signatureMap: { events: [{ id: 'compound', bar: 0, numerator: 3, denominator: 8 }] },
		sampleRate: 48_000, startFrame: endFrame - 100_000, endFrame, pixelsPerFrame: 0.1,
	});
	const lastPulse = Math.floor(endFrame / 24_000) * 24_000;
	assert.deepEqual(ticks.map(tick => tick.frame), [lastPulse - 72_000, lastPulse - 48_000, lastPulse - 24_000, lastPulse]);
});

test('a pulse that rounds to the visible endpoint remains visible', () => {
	const ticks = createMusicalRulerTicks({
		tempoMap: { mode: 'musical', events: [{ beat: { num: 0, den: 1 }, bpm: { num: 100, den: 1 } }] },
		signatureMap: { events: [{ id: 'compound', bar: 0, numerator: 3, denominator: 8 }] },
		sampleRate: 8, startFrame: 0, endFrame: 2,
	});
	assert.deepEqual(ticks.map(tick => tick.frame), [0, 2]);
});

test('a bar that rounds down to the last visible frame gets its label', () => {
	const viewport = {
		tempoMap: { mode: 'musical' as const, events: [{ beat: { num: 0, den: 1 }, bpm: { num: 129, den: 1 } }] },
		signatureMap: { events: [{ id: 'common', bar: 0, numerator: 4, denominator: 4 }] },
		sampleRate: 48_000, startFrame: 0,
	};
	assert.equal(createMusicalRulerTicks({ ...viewport, endFrame: 89_301 }).some(tick => tick.bar === 1), false);
	assert.deepEqual(createMusicalRulerTicks({ ...viewport, endFrame: 89_302 }).at(-1), {
		frame: 89_302, bar: 1, beat: 0, major: true, label: '2',
	});
});

test('the map-aware renderer is selected only for a changing beats-and-measures ruler', () => {
	const changing = { tempoMap: TEMPO_MAP, signatureMap: SIGNATURE_MAP };
	assert.equal(usesMusicalMapRuler({ ...changing, timeDisplay: { format: 'beats+measures' } }), true);
	assert.equal(usesMusicalMapRuler({ ...changing, timeDisplay: { format: 'minutes-seconds' } }), false);
	assert.equal(usesMusicalMapRuler({
		timeDisplay: { format: 'beats+measures' },
		tempoMap: { ...TEMPO_MAP, events: TEMPO_MAP.events.slice(0, 1) },
		signatureMap: { ...SIGNATURE_MAP, events: SIGNATURE_MAP.events.slice(0, 1) },
	}), false);
	assert.equal(usesMusicalMapRuler({
		timeDisplay: { format: 'beats+measures' },
		tempoMap: { ...TEMPO_MAP, events: TEMPO_MAP.events.slice(0, 1) },
		signatureMap: { events: [{ id: 'signature-0', bar: 0, numerator: 6, denominator: 8 }] },
	}), true);
});

test('a singleton compound-meter ruler uses denominator pulses instead of vendor quarter notes', () => {
	const ticks = createMusicalRulerTicks({
		tempoMap: { ...TEMPO_MAP, events: TEMPO_MAP.events.slice(0, 1) },
		signatureMap: { events: [{ id: 'signature-0', bar: 0, numerator: 6, denominator: 8 }] },
		sampleRate: 48_000,
		startFrame: 0,
		endFrame: 72_000,
	});
	assert.equal(ticks.at(-1)?.frame, 72_000);
	assert.equal(ticks.at(-1)?.label, '2');
});

test('ruler widths that already settle pulse visibility skip the extra tempo scan', () => {
	for (const pixelsPerFrame of [0.000001, undefined]) {
		let beatReads = 0;
		const eventCount = 128;
		const tempoMap = { mode: 'musical' as const, events: createFixtureArray(eventCount, (index) => ({
			get beat() { beatReads++; return { num: index, den: 1 }; }, bpm: { num: 120, den: 1 },
		})) };
		const ticks = createMusicalRulerTicks({ tempoMap, signatureMap: SIGNATURE_MAP,
			sampleRate: 48_000, startFrame: 0, endFrame: 127 * 24_000, pixelsPerFrame });
		assert.equal(ticks[0]?.frame, 0);
		assert.equal(beatReads, eventCount * 2);
	}
});

test('musical ruler ticks follow variable tempo and bar-indexed signature maps', () => {
	const ticks = createMusicalRulerTicks({
		tempoMap: TEMPO_MAP,
		signatureMap: SIGNATURE_MAP,
		sampleRate: 48_000,
		startFrame: 0,
		endFrame: 240_000,
	});
	assert.deepEqual(ticks.map(({ frame, bar, beat, major, label }) => ({ frame, bar, beat, major, label })), [
		{ frame: 0, bar: 0, beat: 0, major: true, label: '1' },
		{ frame: 24_000, bar: 0, beat: 1, major: false, label: '1.2' },
		{ frame: 48_000, bar: 0, beat: 2, major: false, label: '1.3' },
		{ frame: 72_000, bar: 0, beat: 3, major: false, label: '1.4' },
		{ frame: 96_000, bar: 1, beat: 0, major: true, label: '2' },
		{ frame: 144_000, bar: 1, beat: 1, major: false, label: '2.2' },
		{ frame: 192_000, bar: 1, beat: 2, major: false, label: '2.3' },
		{ frame: 240_000, bar: 2, beat: 0, major: true, label: '3' },
	]);
});

test('musical ruler tick density stays bounded for zoomed-out compound maps', () => {
	const ticks = createMusicalRulerTicks({
		tempoMap: TEMPO_MAP,
		signatureMap: SIGNATURE_MAP,
		sampleRate: 48_000,
		startFrame: 0,
		endFrame: 48_000 * 60 * 60,
		pixelsPerFrame: 1 / 48_000,
	});
	assert.ok(ticks.length <= 8_192);
	assert.ok(ticks.every(({ frame }, index) => index === 0 || frame > ticks[index - 1]!.frame));
});

test('zoomed-out wide meters skip invisible denominator pulses before enumeration', () => {
	const startedAt = performance.now();
	const ticks = createMusicalRulerTicks({
		tempoMap: { mode: 'musical', events: [
			TEMPO_MAP.events[0]!,
			{ id: 'tempo-beyond-viewport', beat: { num: 5_000_000, den: 1 }, bpm: { num: 1, den: 1_000_000 } },
		] },
		signatureMap: { events: [{ id: 'signature-0', bar: 0, numerator: 1_000, denominator: 4 }] },
		sampleRate: 48_000,
		startFrame: 0,
		endFrame: 24_000 * 1_000 * 4_095,
		pixelsPerFrame: 2e-12,
	});
	const elapsed = performance.now() - startedAt;
	// The whole authored range is narrower than one pixel at this zoom.
	assert.equal(ticks.length, 1);
	assert.equal(ticks[0]?.frame, 0);
	assert.ok(elapsed < 750, `wide-meter ruler generation took ${String(Math.round(elapsed))} ms`);
});

test('maximum-size per-bar signature maps render without quadratic rescans', () => {
	const signatureMap = { events: createFixtureArray(4_096, (bar) => ({
		id: `signature-${String(bar)}`, bar, numerator: bar % 2 ? 3 : 4, denominator: 4,
	})) };
	const startedAt = performance.now();
	const ticks = createMusicalRulerTicks({
		tempoMap: { ...TEMPO_MAP, events: TEMPO_MAP.events.slice(0, 1) },
		signatureMap,
		sampleRate: 48_000,
		startFrame: 0,
		endFrame: 48_000 * 2 * 4_096,
		pixelsPerFrame: 1 / 48_000,
	});
	const elapsed = performance.now() - startedAt;
	assert.ok(ticks.length > 1);
	assert.ok(elapsed < 750, `musical ruler generation took ${String(Math.round(elapsed))} ms`);
});

test('large tempo and signature maps render together without cross-product scans', () => {
	const eventCount = 2_048;
	const startedAt = performance.now();
	const ticks = createMusicalRulerTicks({
		tempoMap: { mode: 'musical', events: createFixtureArray(eventCount, (index) => ({
			id: `tempo-${String(index)}`, beat: { num: index * 4, den: 1 },
			bpm: { num: index % 2 ? 90 : 120, den: 1 },
		})) },
		signatureMap: { events: createFixtureArray(eventCount, (bar) => ({
			id: `signature-${String(bar)}`, bar, numerator: 4, denominator: 4,
		})) },
		sampleRate: 48_000,
		startFrame: 0,
		endFrame: 400_000_000,
		pixelsPerFrame: 1 / 48_000,
	});
	const elapsed = performance.now() - startedAt;
	assert.ok(ticks.length > 1);
	assert.ok(ticks.every((tick, index) => index === 0 || (tick.frame - ticks[index - 1]!.frame) / 48_000 >= 4));
	assert.ok(elapsed < 750, `combined musical ruler generation took ${String(Math.round(elapsed))} ms`);
});

test('the musical ruler reads each sample-locked tempo boundary only once for both viewport endpoints', () => {
	let positionReads = 0;
	const events = createFixtureArray(1_000, (index) => {
		const position = secondsToSampleFrame(index * 2, 48_000);
		return {
			beat: { num: index * 4, den: 1 }, bpm: { num: 120, den: 1 },
			get samplePosition() { positionReads++; return position; },
		};
	});
	const tempoMap = { mode: 'sampleLocked' as const, events };
	const ticks = createMusicalRulerTicks({ tempoMap, signatureMap: SIGNATURE_MAP,
		sampleRate: 48_000, startFrame: 0, endFrame: 96_000 });
	assert.deepEqual(ticks.map(({ frame }) => frame), [0, 24_000, 48_000, 72_000, 96_000]);
	assert.ok(positionReads < 6_100, `read ${String(positionReads)} tempo positions`);
});

test('the musical ruler reuses meter lengths over runs of many bars', () => {
	let meterReads = 0;
	const signatureMap = { events: [{ bar: 0, numerator: 6, get denominator() { meterReads++; return 8; } },
		{ bar: 500, numerator: 3, get denominator() { meterReads++; return 4; } }] };
	const ticks = createMusicalRulerTicks({ tempoMap: { ...TEMPO_MAP, events: [TEMPO_MAP.events[0]!] },
		signatureMap, sampleRate: 48_000, startFrame: 0, endFrame: 72_000 * 1_000 });
	assert.equal(ticks.length, 4_501);
	assert.equal(ticks.find(({ bar }) => bar === 500)?.frame, 36_000_000);
	assert.ok(meterReads < 40, `read ${String(meterReads)} meter denominators`);
});
