/* SPDX-License-Identifier: AGPL-3.0-only */

import { interchangeClipEnvelope, interchangeCroppedFadeEnvelope, interchangeTailEnvelope } from './interchange-clip-envelope.ts';
import { describeClipTimePitchRender } from './clip-time-pitch-cache-plan.js';
import { ClipTimePitchCacheError } from './clip-time-pitch-cache-errors.js';
import { addRationals, scaleSampleFrame, secondsToSampleFrame } from './timeline-time.ts';
import { addDeliveryReportItem, type createDeliveryReport } from './delivery-report.ts';
import type { TimelineInterchangeClip, TimelineInterchangeTrack, TimelineInterchangeFormat } from './timeline-interchange-types.ts';

type Draft = ReturnType<typeof createDeliveryReport>;
const MAXIMUM_CLIP_GAIN = 16;

/** Use the playback cache's own bounds before retaining a pitch-preserving cut. */
export function admitInterchangePitchPreservation(clip: Readonly<Record<string, unknown>>, source: Readonly<Record<string, unknown>>,
	sampleRate: number, format: TimelineInterchangeFormat, draft: Draft): boolean {
	try {
		describeClipTimePitchRender(clip, source, { projectSampleRate: sampleRate });
		return true;
	} catch (error) {
		if (!(error instanceof RangeError) && (!(error instanceof ClipTimePitchCacheError)
			|| !['OUTPUT_LIMIT_EXCEEDED', 'SPEED_RATIO_LIMIT_EXCEEDED'].includes(error.code))) throw error;
		addDeliveryReportItem(draft, { code: `${format}.transformed-item-omitted`, disposition: 'omitted', severity: 'warning',
			scope: { kind: 'clip', id: String(clip.id) }, data: { reason: error.message },
			message: 'The take needs pitch preservation beyond the supported audio layout or render size.' });
		return false;
	}
}

export function interchangeTrackControls(track: TimelineInterchangeTrack, format: TimelineInterchangeFormat, draft: Draft) {
	return { mute: Boolean(track.mute), solo: Boolean(track.solo), pan: track.pan ?? 0, gain: boundedGain(track.gain ?? 1, 4, format, draft) };
}

export function interchangeClipControls(clip: TimelineInterchangeClip, sampleRate: number, duration: number,
	format: TimelineInterchangeFormat, draft: Draft, sourceSampleRate = sampleRate, offset = 0) {
	const end = offset + duration;
	let envelope = clip.envelope?.length ? interchangeClipEnvelope(clip.envelope.map(point => ({ frame: scaleSampleFrame(point.frame, sourceSampleRate, sampleRate, 'point'), value: point.value, interpolation: 'linear' as const })), end, undefined, {
		onCapacity: () => { addDeliveryReportItem(draft, { code: `${format}.envelope-capacity-omitted`, disposition: 'omitted', severity: 'warning',
			data: { clipId: clip.id }, message: 'A clip envelope exceeded the project point limit. Its audio cut and static gain are retained.' }); },
	}) : undefined;
	const authoredDuration = clip.fadeIn?.num || clip.fadeOut?.num
		? secondsToSampleFrame(addRationals(clip.start, clip.duration), sampleRate) - secondsToSampleFrame(clip.start, sampleRate) : end;
	const fade = (value: TimelineInterchangeClip['fadeIn']) => value ? Math.min(authoredDuration, secondsToSampleFrame(value, sampleRate)) : 0;
	const authoredFadeIn = fade(clip.fadeIn), authoredFadeOut = fade(clip.fadeOut);
	const fadeInFrames = offset ? 0 : Math.min(duration, authoredFadeIn);
	const fadeOutFrames = end < authoredDuration || authoredFadeOut > duration ? 0 : authoredFadeOut;
	const scale = !offset && authoredFadeIn > duration ? duration / authoredFadeIn : 1;
	const partialFadeIn = offset > 0 && offset < authoredFadeIn;
	const partialFadeOut = fadeOutFrames === 0 && authoredDuration - authoredFadeOut < end;
	if (partialFadeIn || partialFadeOut || scale !== 1 || (offset && envelope?.length)) {
		const projected = offset
			? interchangeTailEnvelope(envelope ?? [], offset, duration, authoredDuration, partialFadeIn ? authoredFadeIn : 0, partialFadeOut ? authoredFadeOut : 0)
			: interchangeCroppedFadeEnvelope(envelope ?? [], duration, authoredDuration, authoredFadeOut, scale);
		if (projected) envelope = projected;
		else {
			if (offset && envelope?.length) envelope = interchangeTailEnvelope(envelope, offset, duration, authoredDuration) ?? undefined;
			addDeliveryReportItem(draft, { code: `${format}.envelope-capacity-omitted`, disposition: 'omitted', severity: 'warning',
			data: { clipId: clip.id }, message: 'The cropped fade exceeded the editable envelope point limit. The audio cut and existing gain envelope are retained.' });
		}
	}
	let gain = clip.muted ? 0 : clip.gain ?? 1;
	if (format === 'soundcraft' && Number.isFinite(gain) && gain > MAXIMUM_CLIP_GAIN) {
		const ratio = gain / MAXIMUM_CLIP_GAIN;
		const points = envelope?.length ? envelope : [{ frame: 0, value: 1 }, { frame: duration, value: 1 }];
		if (points.every(point => point.value * ratio <= 16)) {
			envelope = points.map(point => ({ ...point, value: point.value * ratio }));
			gain = MAXIMUM_CLIP_GAIN;
		}
	}
	return { ...(envelope ? { envelope } : {}), gain: boundedGain(gain, MAXIMUM_CLIP_GAIN, format, draft), fadeInFrames, fadeOutFrames };
}

function boundedGain(value: number, maximum: number, format: TimelineInterchangeFormat, draft: Draft): number {
	if (!Number.isFinite(value) || value < 0) throw new RangeError('Imported gain must be finite and non-negative.');
	if (value <= maximum) return value;
	addDeliveryReportItem(draft, { code: `${format}.gain-clamped`, disposition: 'converted', severity: 'warning',
		data: { authoredGain: value, importedGain: maximum }, message: 'Gain exceeds the editor range and is limited to its maximum.' });
	return maximum;
}
