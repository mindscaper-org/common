/* SPDX-License-Identifier: AGPL-3.0-only */

import { addDeliveryReportItem } from './delivery-report.ts';
import { withClipLoop } from './audio-clip-loop.ts';
import { clamp } from './dawproject-format.ts';
import { dawprojectImportColor } from './dawproject-colors.ts';
import { dawprojectImportedClipFades } from './dawproject-import-fades.ts';
import { dawprojectWarpClipRange } from './dawproject-import-warps.ts';
import type { DawprojectDecodedMediaInfo } from './dawproject-import-project.ts';
import type { DawprojectAudioEvent } from './dawproject-import-timeline.ts';
import type { Build, DataRecord } from './dawproject-import-structure.ts';

export function createDawprojectAudioClip(event: DawprojectAudioEvent, info: DawprojectDecodedMediaInfo, source: DataRecord, build: Build): DataRecord | null {
	const { sampleRate, draft } = build;
	const sourceRate = info.sampleRate;
	const clipId = build.createStableId('clip');
	const preserve = (startFrame: number, durationFrames: number, sourceStartFrame: number, sourceDurationFrames: number) => {
		const color = dawprojectImportColor(event.color, draft, { kind: 'clip', id: clipId });
		return { id: clipId, sourceId: String(source.id),
			title: event.name?.trim() ? event.name : event.mediaName?.trim() ? event.mediaName : String(source.name),
			...(color ? { color } : {}), timelineStartFrame: startFrame, sourceStartFrame, sourceDurationFrames, durationFrames,
			...dawprojectImportedClipFades(event, startFrame, durationFrames) };
	};
	if (event.loop) {
		const { sourceStartSeconds, sourceDurationSeconds, periodFrames, offsetFrames, endFrame } = event.loop;
		const sourceStartFrame = Math.round(sourceStartSeconds * sourceRate);
		const sourceEnd = Math.round((sourceStartSeconds + sourceDurationSeconds) * sourceRate);
		if (Number.isSafeInteger(sourceStartFrame) && Number.isSafeInteger(sourceEnd)
			&& sourceStartFrame >= 0 && sourceEnd > sourceStartFrame && sourceEnd <= info.frameCount) {
			const sourceDurationFrames = sourceEnd - sourceStartFrame;
			return { ...preserve(event.startFrame, endFrame - event.startFrame, sourceStartFrame, sourceDurationFrames),
				speedRatio: clamp(sourceDurationFrames * sampleRate / (sourceRate * periodFrames), .001, 1000),
				opaqueExtensions: withClipLoop(undefined, { periodFrames, offsetFrames }) };
		}
		addDeliveryReportItem(draft, {
			code: 'dawproject.clip-loops-converted', disposition: 'converted', severity: 'warning', scope: { kind: 'clip', id: clipId },
			message: 'The available source does not cover the complete loop period. The available portion of the first pass is retained.',
		});
	}
	const warped = preservedWarpRange(event, info);
	if (warped) {
		const { startFrame, durationFrames, sourceStartFrame, sourceDurationFrames, warpMap } = warped;
		if (event.startFrame < 0) reportHeadTrim(-event.startFrame / sampleRate);
		if (warped.clippedEof) reportExtent(Math.round((event.sourceOffsetSeconds + event.contentSpanSeconds) * sourceRate) - sourceStartFrame, sourceDurationFrames);
		addDeliveryReportItem(draft, {
			code: 'dawproject.warp-points-preserved', disposition: 'preserved', severity: 'info', scope: { kind: 'clip', id: clipId },
			data: { warpPoints: warpMap.points.length }, message: 'The available forward warp is retained as an editable map in project and source samples.',
		});
		return { ...preserve(startFrame, durationFrames, sourceStartFrame, sourceDurationFrames), warpMap,
			speedRatio: clamp(sourceDurationFrames * sampleRate / (sourceRate * durationFrames), .001, 1000) };
	}
	let startFrame = event.startFrame;
	let sourceOffset = event.sourceOffsetSeconds;
	let span = event.contentSpanSeconds;
	const timelineSeconds = (event.endFrame - startFrame) / sampleRate;
	if (startFrame < 0) {
		// The clip begins before the timeline does; its head is trimmed away.
		const trimmed = -startFrame / sampleRate;
		const speed = timelineSeconds > 0 ? span / timelineSeconds : 1;
		const retainedOffset = event.sourceAtProgrammeOriginSeconds;
		const lostSpan = retainedOffset === undefined ? trimmed * speed : retainedOffset - sourceOffset;
		span -= lostSpan;
		sourceOffset = retainedOffset ?? sourceOffset + lostSpan;
		startFrame = 0;
		reportHeadTrim(trimmed);
	}
	if (sourceOffset < 0 && span > 0) {
		const missing = -sourceOffset;
		startFrame += Math.round((event.endFrame - startFrame) * missing / span);
		span -= missing;
		sourceOffset = 0;
	}
	const durationCandidate = event.endFrame - startFrame;
	if (durationCandidate <= 0 || span <= 0) return null;
	const sourceStartFrame = Math.max(0, Math.round(sourceOffset * sourceRate));
	const available = info.frameCount - sourceStartFrame;
	if (available <= 0) {
		addDeliveryReportItem(draft, {
			code: 'dawproject.clip-out-of-range', disposition: 'omitted', severity: 'warning',
			scope: { kind: 'clip', id: clipId }, data: { sourceStartFrame, frameCount: info.frameCount },
			message: 'The clip starts beyond the end of its audio file and is omitted.',
		});
		return null;
	}
	const requested = Math.max(1, Math.round((sourceOffset + span) * sourceRate) - sourceStartFrame);
	let durationFrames = durationCandidate;
	let sourceDurationFrames = requested;
	if (requested > available) {
		sourceDurationFrames = available;
		durationFrames = Math.max(1, Math.round(durationCandidate * available / requested));
		reportExtent(requested, available);
	}
	const speed = (sourceDurationFrames * sampleRate / sourceRate) / durationFrames;
	const naturalDurationFrames = Math.max(1, Math.round(sourceDurationFrames * sampleRate / sourceRate));
	let speedRatio = 1;
	if (durationFrames !== naturalDurationFrames) {
		speedRatio = clamp(speed, 0.001, 1000);
		addDeliveryReportItem(draft, {
			code: 'dawproject.speed-change-converted', disposition: 'converted', severity: 'info',
			scope: { kind: 'clip', id: clipId }, data: { speedRatio, warpPoints: event.warpPoints },
			message: 'The clip\'s warp becomes a time stretch at its average speed, rendered by the editor\'s own algorithm.',
		});
	}
	if (event.warpPoints > 2) {
		addDeliveryReportItem(draft, {
			code: 'dawproject.warp-points-converted', disposition: 'converted', severity: 'warning',
			scope: { kind: 'clip', id: clipId }, data: { warpPoints: event.warpPoints },
			message: 'Only the clip\'s overall stretch is kept; the interior Warp points that varied its speed are not.',
		});
	}
	if (event.contentInBeats) {
		addDeliveryReportItem(draft, {
			code: 'dawproject.content-beats-converted', disposition: 'converted', severity: 'info',
			scope: { kind: 'clip', id: clipId }, data: {},
			message: 'The clip\'s audio content is positioned in beats; it is read as seconds at the tempo of its origin.',
		});
	}
	if (event.crossfade) {
		addDeliveryReportItem(draft, {
			code: 'dawproject.crossfade-converted', disposition: 'converted', severity: 'info',
			scope: { kind: 'clip', id: clipId }, data: {},
			message: 'A negative fade-in marks an earlier crossfade head; its available source audio and fade timing are retained.',
		});
	}
	return { ...preserve(startFrame, durationFrames, sourceStartFrame, sourceDurationFrames), speedRatio };

	function reportHeadTrim(seconds: number): void {
		addDeliveryReportItem(draft, {
			code: 'dawproject.clip-head-trimmed', disposition: 'converted', severity: 'warning',
			scope: { kind: 'clip', id: clipId }, data: { seconds },
			message: 'The clip started before the arrangement origin; the part before it is not imported.',
		});
	}
	function reportExtent(requestedFrames: number, availableFrames: number): void {
		addDeliveryReportItem(draft, {
			code: 'dawproject.clip-extent-converted', disposition: 'converted', severity: 'warning',
			scope: { kind: 'clip', id: clipId }, data: { looped: event.looped, requestedFrames, availableFrames },
			message: 'The clip runs past the end of its audio file; it is shortened to the audio that exists.',
		});
	}
}

function preservedWarpRange(event: DawprojectAudioEvent, info: DawprojectDecodedMediaInfo) {
	if (!event.warpAnchors || event.warpAnchors.length <= 2) return undefined;
	try { return dawprojectWarpClipRange(event.warpAnchors, info.sampleRate, info.frameCount); }
	catch (error) { if (!(error instanceof RangeError)) throw error; return undefined; }
}
