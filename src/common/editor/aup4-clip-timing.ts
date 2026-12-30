/* SPDX-License-Identifier: AGPL-3.0-only */

import { audacityXmlAttribute } from './audacity-binary-xml.js';
import { booleanValue } from './aup4-conversion-values.js';
import { secondsToSampleFrame } from './timeline-time.ts';
import { finiteNumberOr } from '../foundation/scalar-admission.ts';

type AudacityXmlNode = Parameters<typeof audacityXmlAttribute>[0];
const readAttribute = audacityXmlAttribute as (
	node: AudacityXmlNode, name: string, fallback?: unknown
) => unknown;

export interface Aup4ClipStretch {
	readonly storedStretchRatio: number;
	readonly clipTempo: number | null;
	readonly rawAudioTempo: number | null;
	readonly stretchToTempo: boolean;
	readonly tempoStretchRatio: number;
	readonly stretchRatio: number;
}

export interface Aup4ClipTiming extends Aup4ClipStretch {
	readonly whollyBeforeZero: boolean;
	readonly positiveSubFrame: boolean;
	readonly offsetSeconds: number;
	readonly trimLeftSeconds: number;
	readonly trimRightSeconds: number;
	readonly trimStartFrames: number;
	readonly trimEndFrames: number;
	readonly sourceDurationFrames: number;
	readonly timelineStartFrame: number;
	readonly durationFrames: number;
}

export interface Aup4ClipTempoStretchInput {
	readonly clipTempo?: unknown;
	readonly rawAudioTempo?: unknown;
	readonly projectTempo?: unknown;
	readonly stretchToTempo?: unknown;
}

/** Resolve the tempo-dependent part of Audacity's effective clip stretch. */
export function aup4ClipTempoStretchRatio(input: Aup4ClipTempoStretchInput): number {
	const clipTempo = optionalPositive(input.clipTempo);
	const rawAudioTempo = optionalPositive(input.rawAudioTempo);
	const projectTempo = optionalPositive(input.projectTempo);
	const stretchToTempo = booleanValue(input.stretchToTempo, true);
	const destinationTempo = clipTempo ?? (stretchToTempo ? projectTempo : null);
	return rawAudioTempo != null && destinationTempo != null
		? rawAudioTempo / destinationTempo
		: 1;
}

/** Read the serialized and effective Audacity stretch state shared by AUP3 and AUP4. */
export function readAup4ClipStretch(
	clipNode: AudacityXmlNode,
	projectTempo: number,
): Aup4ClipStretch {
	const storedStretchRatio = positive(readAttribute(clipNode, 'clipStretchRatio', 1), 1);
	const clipTempo = optionalPositive(readAttribute(clipNode, 'clipTempo', null));
	const rawAudioTempo = optionalPositive(readAttribute(clipNode, 'rawAudioTempo', null));
	const stretchToTempo = booleanValue(readAttribute(clipNode, 'clipStretchToMatchTempo', true), true);
	const tempoStretchRatio = aup4ClipTempoStretchRatio({
		clipTempo,
		rawAudioTempo,
		projectTempo,
		stretchToTempo,
	});
	return Object.freeze({
		storedStretchRatio,
		clipTempo,
		rawAudioTempo,
		stretchToTempo,
		tempoStretchRatio,
		stretchRatio: storedStretchRatio * tempoStretchRatio,
	});
}

/** Translate Audacity clip offsets, trims, and tempo stretch into exact project frames. */
export function readAup4ClipTiming(
	clipNode: AudacityXmlNode,
	frameCount: number,
	trackRate: number,
	projectRate: number,
	projectTempo: number,
): Aup4ClipTiming {
	const stretch = readAup4ClipStretch(clipNode, projectTempo);
	let trimLeftSeconds = nonNegative(readAttribute(clipNode, 'trimLeft', 0));
	const trimRightSeconds = nonNegative(readAttribute(clipNode, 'trimRight', 0));
	const offsetSeconds = finite(readAttribute(clipNode, 'offset', 0), 0);
	const visibleStartSeconds = offsetSeconds + trimLeftSeconds;
	const sequenceSeconds = frameCount / trackRate * stretch.stretchRatio;
	const visibleEndSeconds = offsetSeconds + sequenceSeconds - trimRightSeconds;
	const whollyBeforeZero = visibleStartSeconds < 0 && visibleEndSeconds <= 0;
	const visibleSeconds = sequenceSeconds - (trimLeftSeconds + trimRightSeconds);
	if (visibleStartSeconds < 0 && !whollyBeforeZero) trimLeftSeconds -= visibleStartSeconds;
	const roundedTrimStart = secondsToSampleFrame(trimLeftSeconds / stretch.stretchRatio, trackRate);
	const roundedTrimEnd = secondsToSampleFrame(trimRightSeconds / stretch.stretchRatio, trackRate);
	const roundedSourceFrames = Math.max(0, frameCount - roundedTrimStart - roundedTrimEnd);
	// A native cut the editing grid would drop can keep a Bin window with
	// its original clock and trim, independently of timeline playback.
	const positiveSubFrame = visibleStartSeconds >= 0 && visibleSeconds > 0
		&& visibleSeconds < 1 / projectRate
		&& secondsToSampleFrame(visibleSeconds, projectRate) === 0
		&& secondsToSampleFrame(roundedSourceFrames / trackRate * stretch.stretchRatio, projectRate) === 0;
	const minimumFrames = positiveSubFrame || (whollyBeforeZero && visibleSeconds > 0) ? 1 : 0;
	const trimStartFrames = Math.min(frameCount - minimumFrames, roundedTrimStart);
	const trimEndFrames = minimumFrames ? Math.min(frameCount - trimStartFrames - 1, roundedTrimEnd) : roundedTrimEnd;
	const sourceDurationFrames = Math.max(0, frameCount - trimStartFrames - trimEndFrames);
	return Object.freeze({
		...stretch,
		whollyBeforeZero,
		positiveSubFrame,
		offsetSeconds,
		trimLeftSeconds,
		trimRightSeconds,
		trimStartFrames,
		trimEndFrames,
		sourceDurationFrames,
		timelineStartFrame: Math.max(0, secondsToSampleFrame(offsetSeconds + trimLeftSeconds, projectRate)),
		durationFrames: Math.max(minimumFrames, secondsToSampleFrame(
			(sourceDurationFrames / trackRate) * stretch.stretchRatio,
			projectRate,
		)),
	});
}

function finite(value: unknown, fallback: number): number {
	const number = Number(value);
	return finiteNumberOr(number, fallback);
}

function positive(value: unknown, fallback: number): number {
	const number = Number(value);
	return Number.isFinite(number) && number > 0 ? number : fallback;
}

function optionalPositive(value: unknown): number | null {
	const number = Number(value);
	return value != null && value !== '' && Number.isFinite(number) && number > 0 ? number : null;
}

function nonNegative(value: unknown): number {
	const number = Number(value);
	return Number.isFinite(number) && number >= 0 ? number : 0;
}
