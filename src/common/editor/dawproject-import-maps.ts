/* SPDX-License-Identifier: AGPL-3.0-only */

import { addDeliveryReportItem, type createDeliveryReport } from './delivery-report.ts';
import { attribute, childElements, integerAttribute, numberAttribute, type XmlElement } from './dawproject-xml.ts';
import { clamp, rationalFromDouble } from './dawproject-format.ts';
import { createDawprojectTempoClock, type DawprojectTempoClock, type DawprojectTempoPoint } from './dawproject-import-tempo.ts';
import { createIndexedBeatFrameProjector, createIndexedTempoClock } from './indexed-tempo-projector.ts';
import { validateSampleLockedTempoBeatAuthority, validateTempoInverseRationalClosure } from './timeline-tempo-inverse.ts';
import { beatToSampleFrame, divideRationals, normalizeRational, secondsToSampleFrame, type HoldTempoEvent, type HoldTempoMap, type SampleFrame } from './timeline-time.ts';
import { AUDIO_EDITOR_FOUNDATION_MAXIMUM_EVENTS } from './project-foundation-validation.ts';
import type { DawprojectDocument } from './dawproject-import.ts';
import { compareNumbersAscending } from '../foundation/number-order.ts';

type Draft = ReturnType<typeof createDeliveryReport>;
type DataRecord = Record<string, unknown>;
type Grid = Readonly<{ map: HoldTempoMap; beats: readonly number[]; full: boolean }>;
const GRID_ERROR_SECONDS = 0.001;

/** Resolve programme time with the native curve and construct an editable held grid separately. */
export function buildDawprojectTempo(document: DawprojectDocument, draft: Draft, sampleRate: number) {
	const transport = document.transport.tempo;
	let rootBpm = transport?.value ?? 120;
	if (transport && transport.unit !== null && transport.unit !== 'bpm') {
		addDeliveryReportItem(draft, {
			code: 'dawproject.tempo-unit-converted', disposition: 'converted', severity: 'warning',
			data: { unit: transport.unit }, message: 'The transport tempo is not stated in BPM; 120 BPM is used.',
		});
		rootBpm = 120;
	}
	const automation = document.arrangement?.tempoAutomation;
	const unit = automation ? attribute(automation, 'timeUnit') ?? 'beats' : 'beats';
	const clockUnit = unit === 'seconds' ? 'seconds' : 'beats';
	let clamped = 0, invalid = 0;
	const boundedBpm = (bpm: number) => {
		const bounded = clamp(bpm, 1, 1_000);
		if (bounded !== bpm) clamped++;
		return bounded;
	};
	const points: DawprojectTempoPoint[] = [];
	if (automation && unit !== 'beats' && unit !== 'seconds') {
		addDeliveryReportItem(draft, {
			code: 'dawproject.tempo-automation-omitted', disposition: 'omitted', severity: 'warning',
			data: { timeUnit: unit }, message: 'The tempo automation uses an unknown clock. The transport tempo is used.',
		});
	} else if (automation) {
		for (const point of childElements(automation, 'RealPoint')) {
			try {
				const time = numberAttribute(point, 'time'), bpm = numberAttribute(point, 'value');
				if (time === null || bpm === null || !Number.isFinite(time) || !Number.isFinite(bpm)) { invalid++; continue; }
				points.push({ time, bpm: boundedBpm(bpm), linear: attribute(point, 'interpolation') === 'linear' });
			} catch (error) {
				if (!(error instanceof RangeError)) throw error;
				invalid++;
			}
		}
	}
	rootBpm = boundedBpm(rootBpm);
	if (clamped) addDeliveryReportItem(draft, {
		code: 'dawproject.tempo-range-converted', disposition: 'converted', severity: 'warning',
		data: { events: clamped }, message: 'Tempo values outside 1–1000 BPM are clamped to that range.',
	});
	if (invalid) addDeliveryReportItem(draft, {
		code: 'dawproject.tempo-points-omitted', disposition: 'omitted', severity: 'warning',
		data: { points: invalid }, message: 'Tempo points without a usable time and value are omitted. The readable points determine timing.',
	});
	points.sort((left, right) => left.time - right.time);
	const clock = createDawprojectTempoClock(points.filter((point, index) => points[index + 1]?.time !== point.time), clockUnit, rootBpm);
	const ramps = clock.anchors.filter(anchor => anchor.slope !== 0).length;
	const frameAt = (beat: number): number => secondsToSampleFrame(clock.secondAtBeat(beat), sampleRate);
	const secondsChanges = clockUnit === 'seconds' && clock.anchors.length > 1;
	const grid = projectTempoGrid(clock, sampleRate, ramps > 0, secondsChanges);
	const { map } = grid;
	const held = !ramps && !secondsChanges && grid.full;
	const indexedForward = held ? createIndexedBeatFrameProjector(map, sampleRate) : undefined;
	const indexedInverse = held ? createIndexedTempoClock(map, sampleRate) : undefined;
	const tempoChangeBeats = [...new Set([...clock.anchors.slice(1).map(anchor => anchor.beat), ...grid.beats.slice(1)])].sort(compareNumbersAscending);
	const resolver = Object.freeze({ sampleRate, tempoChangeBeats: Object.freeze(tempoChangeBeats), tempoVaries: clock.tempoVaries,
		frameAtBeat: (beat: number) => indexedForward && beat >= 0 ? indexedForward(rationalFromDouble(beat)) : frameAt(beat),
		beatAtFrame: (frame: number) => {
			if (!Number.isFinite(frame)) throw new RangeError('A frame position must be finite.');
			const second = Math.round(frame) / sampleRate;
			return indexedInverse && frame >= 0 ? indexedInverse.beatAtTime(second) : clock.beatAtSecond(second);
		},
	});
	if (ramps) addDeliveryReportItem(draft, {
		code: 'dawproject.tempo-ramps-converted', disposition: 'converted', severity: 'warning', data: { ramps },
		message: 'Imported edits use the original tempo ramps. The editable grid represents tempo with held events.',
	});
	if (!grid.full) addDeliveryReportItem(draft, {
		code: 'dawproject.tempo-grid-converted', disposition: 'converted', severity: 'warning',
		data: { events: map.events.length }, message: 'The editable grid was simplified to fit the project tempo limits. Imported edits use the source clock.',
	});
	if (clock.anchors.length > 1) addDeliveryReportItem(draft, {
		code: 'dawproject.tempo-automation-preserved', disposition: 'preserved', severity: 'info',
		data: { events: clock.anchors.length }, message: 'Tempo automation is used to position edits in its authored clock.',
	});
	return { map, resolver, beatAtSecond: clock.beatAtSecond };
}

function projectTempoGrid(clock: DawprojectTempoClock, sampleRate: number, ramps: boolean, seconds: boolean): Grid {
	if (ramps || seconds) {
		try { return sampleLockedGrid(clock, sampleRate, ramps); }
		catch (error) { if (!(error instanceof RangeError)) throw error; }
		if (ramps) {
			try { return { ...sampleLockedGrid(clock, sampleRate, false), full: false }; }
			catch (error) { if (!(error instanceof RangeError)) throw error; }
		}
	}
	const anchors = boundedAnchors(clock);
	const heldMap = (source: typeof anchors): HoldTempoMap => ({ mode: 'musical', events: source.map(({ beat, bpm }, index) => ({
		id: `tempo-${index + 1}`, beat: rationalFromDouble(beat), bpm: rationalFromDouble(bpm),
	})) });
	let map = heldMap(anchors);
	try {
		validateTempoInverseRationalClosure(map, sampleRate);
		beatToSampleFrame(map.events.at(-1)!.beat, map, sampleRate);
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		map = heldMap(anchors.slice(0, 1));
	}
	return { map, beats: anchors.map(anchor => anchor.beat), full: !ramps && !seconds && map.events.length === clock.anchors.length };
}

function boundedAnchors(clock: DawprojectTempoClock) {
	const last = clock.anchors.length - 1;
	const capacity = AUDIO_EDITOR_FOUNDATION_MAXIMUM_EVENTS;
	return clock.anchors.length <= capacity ? clock.anchors : Array.from({ length: capacity },
		(_, index) => clock.anchors[Math.floor(index * last / (capacity - 1))]!);
}

function sampleLockedGrid(clock: DawprojectTempoClock, sampleRate: number, adaptive: boolean): Grid {
	const source = adaptive ? clock.anchors : boundedAnchors(clock);
	const anchors: { frame: SampleFrame; beatTicks: number; nativeBeat: number }[] = [];
	// Use one common beat denominator so deriving subsequent beats remains exactly reversible.
	const beatTicksPerBeat = 60 * sampleRate;
	const append = (beat: number) => {
		const frame = secondsToSampleFrame(clock.secondAtBeat(beat), sampleRate);
		const previous = anchors.at(-1);
		if (previous && frame <= previous.frame) return;
		if (anchors.length >= AUDIO_EDITOR_FOUNDATION_MAXIMUM_EVENTS) throw new RangeError('The DAWproject edit grid has too many tempo anchors.');
		const exactBeatTicks = Math.round(beat * beatTicksPerBeat);
		const beatTicks = previous ? Math.max(previous.beatTicks + 1,
			Math.min(exactBeatTicks, previous.beatTicks + 1_000 * (frame - previous.frame))) : exactBeatTicks;
		anchors.push({ frame, beatTicks, nativeBeat: beat });
	};
	for (const [index, left] of source.entries()) {
		append(left.beat);
		const right = source[index + 1];
		if (!adaptive || !right || !left.slope) continue;
		const addInterior = (from: number, to: number): void => {
			const middle = (from + to) / 2;
			if (middle <= from || middle >= to || clock.maximumTimingCurvature(left, from, to) * (to - from) ** 2 / 8 <= GRID_ERROR_SECONDS) return;
			const frame = secondsToSampleFrame(clock.secondAtBeat(middle), sampleRate);
			if (frame <= secondsToSampleFrame(clock.secondAtBeat(from), sampleRate) || frame >= secondsToSampleFrame(clock.secondAtBeat(to), sampleRate)) return;
			addInterior(from, middle);
			append(middle);
			addInterior(middle, to);
		};
		addInterior(left.beat, right.beat);
	}
	const events: (HoldTempoEvent & { id: string })[] = anchors.map(({ frame, beatTicks }, index) => {
		const next = anchors[index + 1];
		return { id: `tempo-${index + 1}`, samplePosition: frame, beat: divideRationals(beatTicks, beatTicksPerBeat),
			bpm: next ? normalizeRational({ num: next.beatTicks - beatTicks, den: next.frame - frame }) : rationalFromDouble(source.at(-1)!.bpm) };
	});
	const map: HoldTempoMap = { mode: 'sampleLocked', events };
	validateSampleLockedTempoBeatAuthority(map, sampleRate);
	validateTempoInverseRationalClosure(map, sampleRate);
	const beats = anchors.map(anchor => anchor.nativeBeat);
	const retained = new Set(beats);
	return { map, beats, full: clock.anchors.every(anchor => retained.has(anchor.beat)) };
}

export function buildSignatureMap(document: DawprojectDocument, draft: Draft, beatAtSecond: (seconds: number) => number): DataRecord {
	const root = document.transport.timeSignature ?? { numerator: 4, denominator: 4 };
	const events: { id: string; bar: number; numerator: number; denominator: number }[] = [
		{ id: 'signature-1', bar: 0, numerator: root.numerator, denominator: root.denominator },
	];
	const automation = document.arrangement?.timeSignatureAutomation;
	if (!automation) return { events };
	const points = childElements(automation, 'TimeSignaturePoint')
		.map((point) => ({
			beat: signaturePointBeat(point, attribute(automation, 'timeUnit'), beatAtSecond),
			numerator: integerAttribute(point, 'numerator') ?? 0,
			denominator: integerAttribute(point, 'denominator') ?? 0,
		}))
		.filter((point) => Number.isFinite(point.beat) && point.numerator > 0 && point.denominator > 0)
		.sort((left, right) => left.beat - right.beat);
	const finalPoints = points.filter((point, index) => points[index + 1]?.beat !== point.beat);
	const initial = finalPoints.filter(point => point.beat <= 0).at(-1);
	if (initial) events[0] = { ...events[0]!, numerator: initial.numerator, denominator: initial.denominator };
	let previousBeat = 0;
	let offBar = 0;
	for (const point of finalPoints) {
		if (point.beat <= 0) continue;
		const previous = events.at(-1)!;
		const barsSince = (point.beat - previousBeat) / (previous.numerator * 4 / previous.denominator);
		const bar = previous.bar + Math.round(barsSince);
		if (Math.abs(barsSince - Math.round(barsSince)) > 1e-6) offBar += 1;
		if (bar === previous.bar) {
			events[events.length - 1] = { ...previous, numerator: point.numerator, denominator: point.denominator };
			continue;
		}
		if (bar <= previous.bar) continue;
		previousBeat = previousBeat + (bar - previous.bar) * (previous.numerator * 4 / previous.denominator);
		events.push({ id: `signature-${events.length + 1}`, bar, numerator: point.numerator, denominator: point.denominator });
	}
	if (offBar > 0) {
		addDeliveryReportItem(draft, {
			code: 'dawproject.signature-points-converted', disposition: 'converted', severity: 'warning',
			data: { points: offBar }, message: 'Time signatures change on bar lines here; a change between bars moves to the nearest bar.',
		});
	}
	if (events.length > 1) {
		addDeliveryReportItem(draft, {
			code: 'dawproject.signature-automation-preserved', disposition: 'preserved', severity: 'info',
			data: { events: events.length }, message: 'Time-signature automation points become signature map events at their bars.',
		});
	}
	return { events };
}

function signaturePointBeat(point: XmlElement, unit: string | null, beatAtSecond: (seconds: number) => number): number {
	const time = numberAttribute(point, 'time') ?? Number.NaN;
	if (unit !== 'seconds' || !Number.isFinite(time) || time < 0) return time;
	return beatAtSecond(time);
}
