/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	resolveVideoDisplayGeometry,
	videoSourcePresentedSize,
	type VideoDisplayGeometry,
} from './video-display-geometry.ts';
import {
	type VideoSourceAudioStream,
	type VideoSourceCharacteristics,
	type VideoSourceStartTimecode,
} from './video-source-characteristics.ts';
import { normalizeVideoSourceCharacteristicsForConsumer } from './video-source-characteristics-consumer.ts';
import { indexedUnretimedVideoFrameAtSample } from './video-source-time.ts';
import { sequenceFrameAtSample } from './sequence-frame-navigation.ts';
import { projectTrackFolderMediaStateV12 } from './track-folder-media-runtime.ts';
import { createVisibleVideoTrackPredicate } from './video-track-visibility.js';
import {
	formatSequenceTimecode,
	normalizeSourceFrameRate,
	sequenceTimecodeFromFrameCount,
	sequenceTimecodeToFrameCount,
	type SequenceRationalRate,
} from './sequence-timecode.ts';
import {
	resolveVideoRetimeProgramOrdinal,
	VideoRetimeProgramOrdinalUnavailableError,
	type VideoRetimeProgramOrdinalBridge,
} from './video-retime-program-ordinal-bridge.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';
import { clampUpperFirst } from '../foundation/number-clamp.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';

/**
 * Project-facing source properties: what a probe reported about a video source,
 * and what the product must disclose because it records a characteristic it
 * does not act on. Nothing here is persisted; every value is derived on demand,
 * and an unreported characteristic stays visibly unknown rather than defaulted.
 */

export type SourcePropertyNote =
	| 'interlaced-presented-as-coded'
	| 'rotation-not-applied'
	| 'geometry-disagrees'
	| 'additional-audio-programs'
	| 'conformed-at-ingest'
	| 'timing-unprobed';

export interface SourcePropertiesView {
	readonly sourceId: string;
	readonly name: string;
	readonly frameRate: SequenceRationalRate;
	readonly frameCount: number;
	readonly videoCodec: string | null;
	readonly audioCodec: string | null;
	readonly presentedWidth: number;
	readonly presentedHeight: number;
	readonly characteristics: VideoSourceCharacteristics;
	readonly geometry: VideoDisplayGeometry;
	readonly startTimecodeLabel: string | null;
	readonly timingMode: string;
	readonly timingBackend: string | null;
	readonly extractedAudioStream: VideoSourceAudioStream | null;
	readonly notes: readonly SourcePropertyNote[];
}

export interface SourceTimecodeReading {
	readonly sourceId: string;
	readonly sourceName: string;
	readonly clipId: string;
	readonly sourceFrame: number;
	readonly label: string;
	readonly originReported: boolean;
}

type DataRecord = Readonly<Record<string, unknown>>;

/** Describe one persisted video source for the properties surface. */
export function resolveVideoSourcePropertiesView(sourceValue: unknown): SourcePropertiesView {
	const source = record(sourceValue, 'source');
	if (source.kind !== 'video') throw new TypeError('Source properties describe a video source.');
	const frameRate = normalizeSourceFrameRate(source.frameRate);
	const characteristics = normalizeVideoSourceCharacteristicsForConsumer(
		source.characteristics ?? null,
		{ rate: frameRate },
	);
	const presented = videoSourcePresentedSize(source) ?? { width: 1, height: 1 };
	const geometry = resolveVideoDisplayGeometry(characteristics, presented);
	const decision = record(source.timingDecision ?? {}, 'source.timingDecision');
	const extractedAudioStream = characteristics.audioStreams?.find(
		(stream) => stream.index === characteristics.extractedAudioStreamIndex,
	) ?? null;
	return Object.freeze({
		sourceId: String(source.id ?? ''),
		name: String(source.name ?? ''),
		frameRate,
		frameCount: Number(source.sourceFrameCount ?? 0),
		videoCodec: characteristics.videoCodec ?? optionalText(source.videoCodec),
		audioCodec: extractedAudioStream?.codec ?? optionalText(source.audioCodec),
		presentedWidth: presented.width,
		presentedHeight: presented.height,
		characteristics,
		geometry,
		startTimecodeLabel: characteristics.startTimecode
			? formatSequenceTimecode(
				characteristics.startTimecode,
				frameRate,
				characteristics.startTimecode.dropFrame,
			)
			: null,
		timingMode: String(decision.mode ?? 'conform-cfr-at-ingest'),
		timingBackend: optionalText(decision.backend),
		extractedAudioStream,
		notes: sourceNotes(characteristics, geometry, decision),
	});
}

/**
 * The SMPTE label a source's own recorded origin gives one of its frames. Every
 * surface that names a source frame reads it from here, so a readout and a
 * monitor cannot drift into two labels for the same frame.
 */
/**
 * The source frame an unretimed occurrence draws without a timing index.
 *
 * A clip without a retime map still maps proportionally: uniform rate
 * stretch persists sequenceFrameCount !== sourceFrameCount with no map, and
 * playback resolves the drawn frame by progress through the placement, so
 * every readout must do the same — a 1:1 walk would name frames the program
 * never shows and can leave the clip's own source range.
 */
export function proportionalSourceFrame(
	sourceIn: number,
	sourceFrameCount: number,
	sequenceStartFrame: number,
	sequenceFrameCount: number,
	frame: number,
): number {
	const base = Number.isSafeInteger(sourceIn) ? sourceIn : 0;
	if (!isSafeIntegerInRange(sourceFrameCount, 1)
		|| !isSafeIntegerInRange(sequenceFrameCount, 1)) {
		return base + (frame - sequenceStartFrame);
	}
	const offset = Math.floor((frame - sequenceStartFrame) * sourceFrameCount / sequenceFrameCount);
	return base + clampUpperFirst(offset, 0, sourceFrameCount - 1);
}

export function sourceFrameTimecodeLabel(
	rate: SequenceRationalRate,
	origin: VideoSourceStartTimecode | null,
	sourceFrame: number,
): string {
	const dropFrame = origin?.dropFrame ?? false;
	const originFrames = origin ? sequenceTimecodeToFrameCount(origin, rate, dropFrame) : 0;
	return formatSequenceTimecode(
		sequenceTimecodeFromFrameCount(originFrames + sourceFrame, rate, dropFrame),
		rate,
		dropFrame,
	);
}

/** Read the source timecode of the foreground video under the playhead. */
export function resolveSourceTimecodeAtSample(
	projectValue: unknown,
	sample: number,
	sequenceId?: string,
	bridgeValue?: VideoRetimeProgramOrdinalBridge,
): SourceTimecodeReading | null {
	const project = projectTrackFolderMediaStateV12(record(projectValue, 'project'));
	const sampleRate = Number(project.sampleRate);
	if (!isSafeIntegerInRange(sampleRate, 1)) return null;
	const sequences = Array.isArray(project.sequences) ? project.sequences : [];
	const targetId = sequenceId ?? String(project.primarySequenceId ?? '');
	const sequence = sequences.find((value) => isRecord(value) && String(value.id) === targetId);
	if (!isRecord(sequence)) return null;
	const timelineSample = Math.max(0, Math.trunc(sample));
	const frame = sequenceFrameAtSample(
		timelineSample,
		normalizeSourceFrameRate(sequence.rate),
		sampleRate,
	);
	const selection = resolveProgramVideoClipAtFrame(project, sequence, frame);
	if (!selection) return null;
	const { clip, start, end } = selection;
	const sources = Array.isArray(project.sources) ? project.sources : [];
	const source = findVideoSource(sources, clip.sourceId);
	if (!source) return null;
	const rate = normalizeSourceFrameRate(source.frameRate);
	const characteristics = normalizeVideoSourceCharacteristicsForConsumer(source.characteristics ?? null, { rate });
	const origin = characteristics.startTimecode;
	const sourceIn = Number(clip.sourceInFrame ?? clip.sourceStartFrame ?? 0);
	let retimedSourceFrame: number | null;
	try {
		if (clip.retimeMap != null && !bridgeValue) {
			throw new VideoRetimeProgramOrdinalUnavailableError();
		}
		retimedSourceFrame = bridgeValue
			? resolveVideoRetimeProgramOrdinal(bridgeValue, { project, clip, source, timelineSample })
			: null;
	} catch (error: unknown) {
		if (!(error instanceof VideoRetimeProgramOrdinalUnavailableError)) throw error;
		return null;
	}
	const sourceFrame = retimedSourceFrame
		?? indexedUnretimedVideoFrameAtSample(project, clip, source, timelineSample)
		?? proportionalSourceFrame(sourceIn, Number(clip.sourceFrameCount ?? clip.sourceDurationFrames), start, end - start, frame);
	return Object.freeze({
		sourceId: String(source.id ?? ''),
		sourceName: String(source.name ?? ''),
		clipId: String(clip.id ?? ''),
		sourceFrame,
		label: sourceFrameTimecodeLabel(rate, origin, sourceFrame),
		originReported: origin !== null,
	});
}

interface ProgramVideoClip {
	readonly clip: DataRecord;
	readonly trackId: string | null;
	readonly start: number;
	readonly end: number;
}

/** Select picture in foreground-first track order, with an explicit edit target taking precedence. */
export function resolveProgramVideoClipAtFrame(
	project: DataRecord,
	sequence: DataRecord,
	frame: number,
	targetTrackId?: string | null,
): ProgramVideoClip | null {
	const members = Array.isArray(sequence.trackIds) ? new Set(sequence.trackIds.map(String)) : null;
	const tracks = Array.isArray(project.tracks) ? project.tracks.filter(isRecord)
		.filter(track => members === null || members.has(String(track.id))) : null;
	const sequenceId = String(sequence.id);
	const active: ProgramVideoClip[] = [];
	for (const clip of Array.isArray(project.clips) ? project.clips : []) {
		if (!isRecord(clip) || clip.kind !== 'video' || String(clip.sequenceId ?? sequenceId) !== sequenceId) continue;
		const start = Number(clip.sequenceStartFrame);
		const end = Number(clip.sequenceEndFrame ?? start + Number(clip.sequenceFrameCount));
		if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || frame < start || frame >= end) continue;
		const placement = { clip, trackId: null, start, end };
		if (tracks === null) return placement;
		active.push(placement);
	}
	if (active.length === 0) return null;
	const activeIds = new Set(active.map(({ clip }) => String(clip.id)));
	const isVisible = createVisibleVideoTrackPredicate(tracks);
	const byClipId = new Map<string, Readonly<{ id: string; priority: number }>>();
	for (const [index, track] of (tracks ?? []).entries()) {
		const id = String(track.id);
		const targeted = id === targetTrackId;
		if (track.type !== 'video' || (!targeted && !isVisible(track))) continue;
		const candidate = { id, priority: targeted ? -1 : index };
		for (const clipId of Array.isArray(track.clipIds) ? track.clipIds : []) {
			const key = String(clipId);
			if (activeIds.has(key)) byClipId.set(key, candidate);
		}
	}
	let selected: ProgramVideoClip | null = null;
	let priority = Number.POSITIVE_INFINITY;
	for (const placement of active) {
		const track = byClipId.get(String(placement.clip.id));
		if (!track || track.priority >= priority) continue;
		selected = { ...placement, trackId: track.id };
		if (track.priority === -1) return selected;
		priority = track.priority;
	}
	return selected;
}

/**
 * The video source the properties surface describes: the selected video clip's
 * source when there is one - including a Project Bin item, which is where an
 * import lands - and otherwise the source under the playhead.
 */
export function resolveInspectedVideoSource(
	projectValue: unknown,
	sample: number,
	sequenceId?: string,
	bridgeValue?: VideoRetimeProgramOrdinalBridge,
): DataRecord | null {
	const project = record(projectValue, 'project');
	const sources = Array.isArray(project.sources) ? project.sources : [];
	const sourceById = (id: unknown) => findVideoSource(sources, id);
	const selection = isRecord(project.selection) ? project.selection : null;
	const selectedIds = Array.isArray(selection?.clipIds) ? selection.clipIds : [];
	const bin = isRecord(project.projectBin) && Array.isArray(project.projectBin.clips)
		? project.projectBin.clips
		: [];
	const clips = [...(Array.isArray(project.clips) ? project.clips : []), ...bin];
	for (const id of selectedIds) {
		const clip = clips.find((candidate) => isRecord(candidate)
			&& candidate.id === id && candidate.kind === 'video');
		const source = isRecord(clip) ? sourceById(clip.sourceId) : null;
		if (isRecord(source)) return source;
	}
	const reading = resolveSourceTimecodeAtSample(project, sample, sequenceId, bridgeValue);
	return reading ? sourceById(reading.sourceId) : null;
}

function sourceNotes(
	characteristics: VideoSourceCharacteristics,
	geometry: VideoDisplayGeometry,
	decision: DataRecord,
): readonly SourcePropertyNote[] {
	const notes: SourcePropertyNote[] = [];
	if (characteristics.fieldOrder && characteristics.fieldOrder !== 'progressive') {
		notes.push('interlaced-presented-as-coded');
	}
	// A residual stretch is applied by the surfaces that present this source; a
	// residual rotation is not, so it stays disclosed instead.
	if (geometry.residualRotationDegrees !== 0) notes.push('rotation-not-applied');
	if (geometry.reconciliation === 'disagreed') notes.push('geometry-disagrees');
	if ((characteristics.audioStreams?.length ?? 0) > 1) notes.push('additional-audio-programs');
	if (decision.mode === 'conform-cfr-at-ingest') {
		notes.push(decision.backend ? 'conformed-at-ingest' : 'timing-unprobed');
	}
	return Object.freeze(notes);
}

function optionalText(value: unknown): string | null {
	return typeof value === 'string' && value.length && value !== 'unknown' ? value : null;
}

function findVideoSource(sources: readonly unknown[], id: unknown): DataRecord | null {
	const source = sources.find((candidate) => isRecord(candidate)
		&& candidate.id === id && candidate.kind === 'video');
	return isRecord(source) ? source : null;
}

function record(value: unknown, name: string): DataRecord {
	if (!isRecord(value)) throw new TypeError(`${name} must be an object.`);
	return value;
}

function isRecord(value: unknown): value is DataRecord {
	return isNonArrayObject(value);
}
