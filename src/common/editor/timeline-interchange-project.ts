/* SPDX-License-Identifier: AGPL-3.0-only */

import { addRationals, subtractRationals, divideRationals, compareRationals, multiplyRationals, roundRational, scaleSampleFrame, secondsToSampleFrame, type Rational } from './timeline-time.ts';
import { sequenceTimecodeFromFrameCount, sequenceTimecodeToFrameCount } from './sequence-timecode.ts';
import { createDeliveryReport, addDeliveryReportItem, sealDeliveryReport, type DeliveryReport } from './delivery-report.ts';
import { resolveVideoSourceTimingViews } from './video-source-timing-views.ts';
import { videoSourceTimingView, sourceTimeToVideoBoundary, videoBoundaryTime, compareSourceTimes, sourceTimeDifference, shiftSourceTime, type ExactSourceTime, type VideoSourceTimingView } from './video-source-timing-view.ts';
import { rationalFromDouble } from './dawproject-format.ts';
import { normalizeProjectSampleRate } from './project-sample-rate.ts';
import { isUnboundInterchangeAudioSource } from './audio-media-kind.ts';
import { canRelinkInterchangeOriginal } from './interchange-audio-binding.ts';
import { timelineImportIssue, type TimelineInterchangeAudioGeometry, type TimelineInterchangeDocument, type TimelineInterchangeClip, type TimelineInterchangeMedia } from './timeline-interchange-types.ts';
import { admitInterchangePitchPreservation, interchangeClipControls, interchangeTrackControls } from './timeline-interchange-audio-controls.ts';
import { prepareTimelineInterchangeMidi, type TimelineInterchangeMidiSource } from './timeline-interchange-midi.ts';
import { createArdourTempoClock } from './ardour-tempo-clock.ts';
import { projectArdourTempo } from './ardour-tempo-projection.ts';
import { timelineInterchangeMix } from './timeline-interchange-mix.ts';
import { recordOtioStereoAssignmentWitnesses } from './otio-original-width-relink.ts';
import { timelineInterchangeTrackTree } from './timeline-interchange-track-tree.ts';
import { midiScoreChannels } from './midi-track-channels.ts';
import { withMidiClipData, withMidiTrackData } from './midi-model.ts';
import { MAX_WEB_AUDIO_CHANNELS } from './terminal-channel-widths.ts';
import type { VideoSourceCharacteristics } from './video-source-characteristics.ts';

export interface TimelineInterchangeImportOptions {
	readonly fileName?: string;
	readonly sampleRate?: number;
	readonly createStableId: (prefix: string) => string;
	/** Decoded source options keyed by normalized document media ID. */
	readonly media?: ReadonlyMap<string, Readonly<Record<string, unknown>> | null>;
	readonly stagedSourceIds?: ReadonlyMap<string, string>;
	readonly midiFiles?: ReadonlyMap<string, Uint8Array>;
	readonly midiSourceProblems?: ReadonlyMap<string, string>;
	/** Channel count discovered on the first incompatible companion for an offline media ID. */
	readonly channelMismatches?: ReadonlyMap<string, number>;
	/** Matching candidates end before the earliest cut. Null means their probed geometries disagree. */
	readonly audioEndsBeforeCuts?: ReadonlyMap<string, TimelineInterchangeAudioGeometry | null>;
}
export interface TimelineInterchangeImportPlan {
	readonly title: string;
	readonly sampleRate: number;
	readonly project: Record<string, unknown>;
	readonly media: readonly { readonly mediaId: string; readonly sourceId: string }[];
	readonly report: Omit<DeliveryReport, 'direction'> & Readonly<{ direction: 'import' }>;
	readonly midiSources: readonly TimelineInterchangeMidiSource[];
	readonly production: ReturnType<typeof timelineInterchangeMix>;
}

export function buildTimelineInterchangeProject(document: TimelineInterchangeDocument,
	options: TimelineInterchangeImportOptions): TimelineInterchangeImportPlan {
	if (typeof options.createStableId !== 'function') throw new TypeError('Timeline import requires an ID factory.');
	const sampleRate = normalizeProjectSampleRate(options.sampleRate ?? document.sampleRate);
	const midi = prepareTimelineInterchangeMidi(document, options, sampleRate);
	document = midi.document;
	options = { ...options, media: midi.media };
	const title = document.title || options.fileName?.replace(/\.[^.]+$/u, '') || 'Imported timeline';
	const draft = createDeliveryReport({ format: document.format, container: document.format.toUpperCase(),
		sampleRate, channelCount: document.masterChannels });
	for (const issue of document.issues) addDeliveryReportItem(draft, issue);
	let tempoMap = document.tempoMap;
	if (document.ardourTempoPoints) {
		try {
			const grid = projectArdourTempo(createArdourTempoClock(document.ardourTempoPoints), sampleRate);
			tempoMap = grid.map;
			if (grid.conversion) addDeliveryReportItem(draft, timelineImportIssue('ardour', 'tempo-ramp-converted',
				grid.conversion === 'subdivided'
					? 'The project grid approximates Ardour tempo ramps with held tempos. Imported cuts and notes use the original ramps.'
					: 'The project grid keeps the Ardour tempo anchors with held tempos between them. Imported cuts and notes use the original ramps.',
				'converted', { tempoEvents: tempoMap.events.length }));
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			addDeliveryReportItem(draft, timelineImportIssue('ardour', 'tempomap-omitted',
				'The project grid uses its default tempo. Imported cuts and notes retain their resolved timing.', 'omitted', { reason: error.message }));
		}
	}
	const sources: Record<string, unknown>[] = [], clips: Record<string, unknown>[] = [], tracks: Record<string, unknown>[] = [];
	const bindings: { mediaId: string; sourceId: string }[] = [];
	const trackIds = new Map<string, string>();
	const trackWidths = new Map<string, number>();
	const folderIds = new Map(document.folders?.map(folder => [folder.id, options.createStableId('folder')]));
	const sourceByMediaId = new Map<string, { source: Record<string, unknown>; media: TimelineInterchangeMedia; decoded: boolean }>();
	const offlineRemainderByMediaId = new Map<string, Record<string, unknown>>();
	const timingViews = new WeakMap<Readonly<Record<string, unknown>>, VideoSourceTimingView>();
	const allClips = document.tracks.flatMap(track => track.clips);
	const sourceExtent = new Map<string, Rational>();
	const roundedOtioSourceBoundaries = new Set<string>();
	const otioStereoPlaceholders = new Map<string, Record<string, unknown>>();
	for (const clip of allClips) {
		const sourceDuration = clip.audioPlayback?.sourceDuration ?? clip.duration;
		if (clip.start.num < 0 || clip.sourceStart.num < 0 || clip.duration.num <= 0 || sourceDuration.num <= 0) throw new RangeError('Imported clip ranges must be positive.');
		const end = addRationals(clip.sourceStart, sourceDuration);
		if (document.format === 'otio' && !roundedOtioSourceBoundaries.has(clip.mediaId)
			&& [clip.sourceStart, end].some(boundary => (BigInt(boundary.num) * BigInt(sampleRate)) % BigInt(boundary.den) !== 0n)) {
			roundedOtioSourceBoundaries.add(clip.mediaId);
		}
		const previous = sourceExtent.get(clip.mediaId);
		if (!previous || compareRationals(end, previous) > 0) sourceExtent.set(clip.mediaId, end);
	}
	for (const item of document.media) {
		const info = options.media?.get(item.id);
		const sourceId = options.stagedSourceIds?.get(item.id) ?? (info?.id ? String(info.id) : options.createStableId('source'));
		if (info && info.kind !== undefined && info.kind !== item.kind) throw new TypeError('Decoded interchange media has a different kind.');
		const authoredExtent = sourceExtent.get(item.id);
		const midiProblem = midi.problems.get(item.id);
		const audioEndsBeforeCuts = options.audioEndsBeforeCuts?.has(item.id) === true;
		const shortAudio = options.audioEndsBeforeCuts?.get(item.id);
		const declaredChannels = item.channelIndices?.length ?? item.channelCount;
		const shortGeometry = shortAudio && Number.isSafeInteger(shortAudio.sampleRate) && shortAudio.sampleRate > 0
			&& Number.isSafeInteger(shortAudio.channelCount) && shortAudio.channelCount >= 1 && shortAudio.channelCount <= MAX_WEB_AUDIO_CHANNELS
			&& (item.sampleRate === undefined || item.sampleRate === shortAudio.sampleRate)
			&& (declaredChannels === undefined || declaredChannels === shortAudio.channelCount) ? shortAudio : null;
		// Without verified audio, the source is an offline placeholder for the authored cuts.
		const cachedOfflineExtent = !info && ((item.kind === 'audio' && !item.midi)
			|| (document.format === 'soundcraft' && item.kind === 'video'));
		const keepAuthoredExtent = midiProblem || audioEndsBeforeCuts || cachedOfflineExtent;
		const expandedOfflineExtent = Boolean(keepAuthoredExtent && item.duration && authoredExtent
			&& compareRationals(item.duration, authoredExtent) < 0);
		const extent = (expandedOfflineExtent ? authoredExtent : item.duration ?? authoredExtent) ?? { num: 1, den: 1 };
		const sourceRate = Number(info?.sampleRate ?? shortGeometry?.sampleRate ?? item.sampleRate ?? sampleRate);
		const frameRate = typeof info?.frameRate === 'number' ? rationalFromDouble(info.frameRate)
			: info?.frameRate as Rational | undefined ?? item.rate ?? document.rate;
		const observedDuration = typeof info?.durationSeconds === 'number' && info.durationSeconds > 0
			? rationalFromDouble(info.durationSeconds) : null;
		const source: Record<string, unknown> = {
			name: item.name || item.path || sourceId, kind: item.kind,
			storageKey: sourceId, sampleRate: sourceRate,
			...(item.kind === 'video'
				? { mimeType: 'video/mp4', width: item.width ?? 1, height: item.height ?? 1, frameRate,
					sampleFrameCount: Math.max(1, ticks(observedDuration ?? extent, { num: sourceRate, den: 1 }, 'enclosingEnd')),
					sourceFrameCount: Math.max(1, ticks(observedDuration ?? extent, frameRate, 'enclosingEnd')) }
				: { mimeType: 'audio/wav', frameCount: Math.max(1, secondsToSampleFrame(extent, sourceRate, 'enclosingEnd')), channelCount: shortGeometry?.channelCount ?? declaredChannels ?? 2, sampleFormat: 'float32' }),
			...info, id: sourceId, ...(item.kind === 'video' ? { frameRate } : {}),
		};
		const characteristics = source.characteristics as VideoSourceCharacteristics | undefined;
		if (item.kind === 'video' && item.startTimecode && item.rate && info?.frameRate != null
			&& characteristics?.startTimecode == null && compareRationals(item.rate, frameRate) === 0) {
			source.characteristics = { ...characteristics, startTimecode: item.startTimecode };
		}
		if (!info) {
			const { startTimecode, pixelAspectRatio, width, height } = item;
			if (item.kind === 'video' && (startTimecode || pixelAspectRatio)) source.characteristics = {
				startTimecode: startTimecode ?? null, pixelAspectRatio: pixelAspectRatio ?? null,
				...(pixelAspectRatio && width && height ? { codedWidth: width, codedHeight: height } : {}),
			};
			const locatorState = { ...(item.missingSourceRecord ? { missingSourceRecord: true } : {}),
				...(item.noAuthoredLocator ? { noAuthoredLocator: true } : {}) };
			const availableChannelCount = options.channelMismatches?.get(item.id);
			const mismatch = availableChannelCount === undefined ? {} : { availableChannelCount, requestedChannelIndices: item.channelIndices };
			const unlocatedReason = availableChannelCount !== undefined ? 'The embedded audio lacks the channels required by the edit.'
				: item.blob ? 'The embedded audio could not be imported.' : 'The session supplies no filename or path for this media.';
			// Relink can convert a provisional clock only when these original source boundaries survived quantization.
			const sourceClockIsPlaceholder = !shortGeometry && item.nativeSampleRateUndeclared === true && Boolean(item.path)
				&& !roundedOtioSourceBoundaries.has(item.id);
			const marker = { format: document.format, mediaId: item.id, path: item.path,
				...(sourceClockIsPlaceholder ? { sourceClockIsPlaceholder: true } : {}),
				...(item.channelIndices ? { channelIndices: item.channelIndices } : {}), ...locatorState, offline: true };
			source.opaqueExtensions = { 'soundscaper.interchange': marker };
			if (!shortGeometry && item.nativeChannelCountUndeclared === true && item.path && !item.midi && source.channelCount === 2) otioStereoPlaceholders.set(sourceId, marker);
			addDeliveryReportItem(draft, { code: `${document.format}.media-missing`, disposition: 'missing',
				severity: item.missingSourceRecord || item.noAuthoredLocator || availableChannelCount !== undefined || midiProblem || audioEndsBeforeCuts ? 'warning' : 'error',
				scope: { kind: 'source', id: sourceId },
				data: { mediaId: item.id, path: item.path, placeholderGeometry: item.kind === 'video' || item.missingSourceRecord === true || audioEndsBeforeCuts || expandedOfflineExtent,
					...locatorState, ...mismatch, ...(midiProblem ? { midiProblem } : {}), ...(audioEndsBeforeCuts ? { audioEndsBeforeCuts } : {}) },
				message: midiProblem
					? `The MIDI source could not be imported. ${midiProblem} Affected cuts retain their timing offline.`
					: audioEndsBeforeCuts
					? 'Matched audio ends before its first cut. The cuts retain their timing offline. Assign a complete copy of the source to recover playback.'
					: item.missingSourceRecord
					? 'The session refers to a missing source record. Its clips retain their timing and can be assigned a source in the editor.'
					: item.noAuthoredLocator
					? `${unlocatedReason} Its clips retain their timing and can be assigned a source in the editor.`
					: availableChannelCount !== undefined
					? 'The edit requires channels absent from the matched audio. Its clips retain their timing offline.'
					: 'Referenced media is unavailable. The edit and an offline source reference are retained; source extent and placeholder geometry describe the imported edit rather than a media probe.' });
		} else bindings.push({ mediaId: item.id, sourceId });
		sources.push(source); sourceByMediaId.set(item.id, { source, media: item, decoded: Boolean(info) });
	}
	for (const track of document.tracks) {
		const id = options.createStableId('track'); trackIds.set(track.id, id);
		const clipIds: string[] = [];
		let width = 1;
		for (const authored of track.clips) {
			const binding = sourceByMediaId.get(authored.mediaId);
			if (!binding) throw new ReferenceError('Imported clip references an undeclared media item.');
			const { source, media, decoded } = binding;
			if (source.kind !== track.kind) throw new TypeError('Imported clip source kind differs from its track.');
			const clipId = options.createStableId('clip');
			const clip = buildClip(authored, source, document, sampleRate, clipId, timingViews);
			if (clip && authored.audioPlayback && !authored.audioPlayback.linkPitchAndTempo
				&& !admitInterchangePitchPreservation(clip, source, sampleRate, document.format, draft)) continue;
			const shortened = clip?.shortened === true;
			const remaining = decoded && media.kind === 'audio' && !media.midi && !authored.midi && (!clip || shortened)
				? offlineRemainder() : null;
			const offline = remaining ? offlineRemainderByMediaId.get(media.id) : undefined;
			const recovery = !track.midi && isUnboundInterchangeAudioSource(offline) && canRelinkInterchangeOriginal(offline)
				? 'Use Relink in the clip menu to select a complete copy of the recording.'
				: 'Reopen the session with a complete copy of the recording to recover playback.';
			if (!clip) {
				addDeliveryReportItem(draft, { code: `${document.format}.clip-out-of-range`, disposition: remaining ? 'missing' : 'omitted', severity: 'warning', scope: { kind: 'clip', id: clipId },
					message: remaining ? `Matched audio ends before this cut can play. The cut retains its timing offline. ${recovery}`
						: 'The clip has no playable extent within the decoded source or on the target time grid.' });
				if (remaining) retainClip(remaining, 0);
				continue;
			}
			retainClip(clip, 0);
			if (remaining) {
				retainClip(remaining, Number(clip.durationFrames));
				addDeliveryReportItem(draft, { code: `${document.format}.clip-tail-retained-offline`, disposition: 'missing', severity: 'warning', scope: { kind: 'clip', id: String(remaining.id) },
					message: `Matched audio ends during this clip. The remaining cut retains its timing offline. ${recovery}` });
			} else if (shortened) {
				addDeliveryReportItem(draft, { code: `${document.format}.clip-source-extent-converted`, disposition: 'converted', severity: 'warning', scope: { kind: 'clip', id: clipId }, message: 'The clip was shortened to fit the decoded media extent.' });
			}

			function retainClip(value: Record<string, unknown>, offset: number) {
				delete value.shortened;
				if (track.kind === 'audio') Object.assign(value, interchangeClipControls(authored, sampleRate, Number(value.durationFrames), document.format, draft, document.sampleRate, offset));
				if (authored.midi) Object.assign(value, withMidiClipData(value, authored.midi));
				clips.push(value); clipIds.push(String(value.id));
				width = Math.max(width, Number(source.channelCount ?? 2));
			}

			function offlineRemainder(): Record<string, unknown> | null {
				const created = !offlineRemainderByMediaId.has(media.id);
				const offline = offlineRemainderByMediaId.get(media.id) ?? offlineRemainderSource(source, media, document.format,
					sourceExtent.get(media.id)!, options.createStableId('source'));
				const full = buildClip(authored, offline, document, sampleRate, clip ? options.createStableId('clip') : clipId, timingViews);
				if (!full || full.shortened) return null;
				if (clip) {
					const offset = Number(clip.durationFrames), sourceOffset = Number(clip.sourceDurationFrames);
					full.timelineStartFrame = Number(full.timelineStartFrame) + offset;
					full.durationFrames = Number(full.durationFrames) - offset;
					full.sourceStartFrame = Number(full.sourceStartFrame) + sourceOffset;
					full.sourceDurationFrames = Number(full.sourceDurationFrames) - sourceOffset;
				}
				if (created) { sources.push(offline); offlineRemainderByMediaId.set(media.id, offline); }
				return full;
			}
		}
		trackWidths.set(id, width);
		const controls = track.kind === 'audio'
			? { effects: track.effects ?? [], ...(track.color ? { color: track.color } : {}), ...interchangeTrackControls(track, document.format, draft) }
			: { mute: Boolean(track.mute), solo: Boolean(track.solo) };
		const importedTrack = { id, type: track.kind, name: track.name, clipIds, ...controls,
			...(track.hidden ? { hidden: true } : {}),
			...(track.opaqueExtensions ? { opaqueExtensions: track.opaqueExtensions } : {}) };
		const channel = track.clips.flatMap(({ midi }) => midi ? midiScoreChannels(midi.notes, midi.interchange?.events) : [])[0] ?? 0;
		tracks.push(track.midi ? withMidiTrackData({ ...importedTrack, height: 142 }, { version: 1, instrument: 'triangle', channel }) : importedTrack);
		if (track.midi) addDeliveryReportItem(draft, { code: `${document.format}.midi-instrument-converted`, disposition: 'converted', severity: 'warning',
			scope: { kind: 'track', id }, message: 'Editable MIDI uses the triangle synthesizer; assign the desired instrument after import.' });
	}
	const trackNodes = timelineInterchangeTrackTree(document, trackIds, folderIds);
	const trackOrder = new Map(trackNodes.filter(node => node.kind === 'track').map((node, index) => [node.id, index]));
	tracks.sort((left, right) => trackOrder.get(String(left.id))! - trackOrder.get(String(right.id))!);
	const folders = new Map(document.folders?.map(folder => [folderIds.get(folder.id)!, folder]));
	const production = timelineInterchangeMix(document, trackIds, tracks, sampleRate, options.createStableId, trackWidths, folderIds);
	recordOtioStereoAssignmentWitnesses(otioStereoPlaceholders, tracks, clips, production.mixer);
	for (const issue of production.issues) addDeliveryReportItem(draft, issue);
	const project: Record<string, unknown> = {
		id: options.createStableId('project'), title, sampleRate, metadata: { title }, sources, clips, tracks,
		...(production.unadmittedAutomation ? { opaqueExtensions: { 'soundscaper.interchange-automation': production.unadmittedAutomation } } : {}),
		...(document.masterChannels === undefined ? {} : { masterChannels: document.masterChannels }),
		master: { ...interchangeTrackControls({ ...document.master, id: 'master', name: 'Master', kind: 'audio', clips: [] }, document.format, draft), effects: document.master?.effects ?? [] },
		...(tempoMap ? { tempoMap } : {}),
		...(document.signatureMap ? { signatureMap: document.signatureMap } : {}),
		automationLanes: production.automationLanes, finishing: { mixer: production.mixer, automationLanes: production.automationLanes },
		timelineAnnotations: document.markers?.map(marker => ({ id: options.createStableId('marker'), sequenceId: 'main-sequence', anchor: 'sample', ...(marker.endFrame === undefined ? { kind: 'marker', positionFrame: scaleSampleFrame(marker.frame, document.sampleRate, sampleRate, 'point') } : { kind: 'region', startFrame: scaleSampleFrame(marker.frame, document.sampleRate, sampleRate, 'point'), endFrame: scaleSampleFrame(marker.endFrame, document.sampleRate, sampleRate, 'point') }), name: marker.name, color: 'auto', batchId: null, opaqueExtensions: {} })),
		trackFolders: trackNodes.filter(node => node.kind === 'folder').map(node => { const folder = folders.get(node.id)!; return { id: node.id, name: folder.name, mute: folder.mute, solo: folder.solo }; }),
		primarySequenceId: 'main-sequence', sequences: [{ id: 'main-sequence', name: title, rate: document.rate,
			dropFrame: document.dropFrame, startTimecode: sequenceTimecodeFromFrameCount(document.startFrameCount, document.rate, document.dropFrame),
			trackIds: tracks.map(track => track.id), trackNodes }],
	};
	addDeliveryReportItem(draft, { code: `${document.format}.timeline-imported`, disposition: 'preserved', severity: 'info', data: { tracks: tracks.length, clips: clips.length, sources: sources.length }, message: 'Timeline tracks, cut placement, source trims and sequence timing were imported.' });
	if (midi.midiSources.length) addDeliveryReportItem(draft, { code: `${document.format}.midi-preserved`, disposition: 'preserved', severity: 'info',
		data: { clips: midi.midiSources.length }, message: 'MIDI notes and channel events were imported as editable MIDI with synthesized audio sources.' });
	return Object.freeze({ title, sampleRate, project, production, media: Object.freeze(bindings), midiSources: Object.freeze(midi.midiSources), report: Object.freeze({ ...sealDeliveryReport(draft), direction: 'import' as const }) });
}

function offlineRemainderSource(decoded: Readonly<Record<string, unknown>>, media: TimelineInterchangeMedia,
	format: TimelineInterchangeDocument['format'], extent: Rational, id: string): Record<string, unknown> {
	const sampleRate = Number(decoded.sampleRate);
	return { id, storageKey: id, kind: 'audio', name: decoded.name, mimeType: 'audio/wav', sampleRate,
		sampleFormat: 'float32', channelCount: decoded.channelCount, frameCount: Math.max(1, secondsToSampleFrame(extent, sampleRate, 'enclosingEnd')),
		opaqueExtensions: { 'soundscaper.interchange': { format, mediaId: media.id, path: media.path,
			...(media.channelIndices ? { channelIndices: media.channelIndices } : {}), offline: true } } };
}

function buildClip(authored: TimelineInterchangeClip, source: Readonly<Record<string, unknown>>, document: TimelineInterchangeDocument,
	sampleRate: number, id: string, timingViews: WeakMap<Readonly<Record<string, unknown>>, VideoSourceTimingView>): Record<string, unknown> | null {
	const usesCameraClock = source.kind === 'video' && document.format === 'edl' && authored.sourceStartClock !== 'media';
	if (usesCameraClock) {
		authored = rebaseEdlCameraOrigin(authored, source);
	}
	const sourceHeadShortened = authored.sourceStart.num < 0;
	if (sourceHeadShortened) {
		if (!usesCameraClock) return null;
		// A camera clock can place the authored in-point before the available media.
		const duration = addRationals(authored.duration, authored.sourceStart);
		if (duration.num <= 0) return null;
		authored = { ...authored, start: subtractRationals(authored.start, authored.sourceStart), duration, sourceStart: { num: 0, den: 1 } };
	}
	const end = addRationals(authored.start, authored.duration);
	if (source.kind === 'video') {
		const sourceRate = source.frameRate as Rational;
		const sequenceStartFrame = ticks(authored.start, document.rate);
		let sequenceEndFrame = ticks(end, document.rate);
		const exact = (source.timingDecision as Readonly<Record<string, unknown>> | undefined)?.mode === 'exact';
		let view = exact ? timingViews.get(source) : undefined;
		if (exact && !view) {
			view = videoSourceTimingView(resolveVideoSourceTimingViews({ sources: [source] }), source);
			timingViews.set(source, view);
		}
		const boundary = (time: Rational) => view ? sourceTimeToVideoBoundary(view, { numerator: BigInt(time.num), denominator: BigInt(time.den) }) : ticks(time, sourceRate);
		let sourceShortened = false;
		if (view) {
			const availableEnd = videoBoundaryTime(view, Number(source.sourceFrameCount));
			sourceShortened = compareSourceTimes(exactTime(addRationals(authored.sourceStart, authored.duration)), availableEnd) > 0;
			if (sourceShortened) {
				const retainedDuration = sourceTimeDifference(availableEnd, exactTime(authored.sourceStart));
				const retainedEnd = shiftSourceTime(exactTime(authored.start), retainedDuration);
				sequenceEndFrame = roundRational(retainedEnd.numerator * BigInt(document.rate.num), retainedEnd.denominator * BigInt(document.rate.den), 'point');
			}
		}
		const sourceInFrame = boundary(authored.sourceStart);
		const statedSourceCount = boundary(addRationals(authored.sourceStart, authored.duration)) - sourceInFrame;
		const sourceFrameCount = Math.min(statedSourceCount, Number(source.sourceFrameCount) - sourceInFrame);
		const sequenceFrameCount = !view && sourceFrameCount < statedSourceCount
			? Math.min(sequenceEndFrame - sequenceStartFrame, Math.floor((sequenceEndFrame - sequenceStartFrame) * sourceFrameCount / statedSourceCount)) : sequenceEndFrame - sequenceStartFrame;
		if (sequenceFrameCount <= 0 || sourceFrameCount <= 0) return null;
		return { id, kind: 'video', title: authored.name, sourceId: source.id, sequenceId: 'main-sequence',
			sequenceStartFrame, sequenceFrameCount, sourceInFrame, sourceFrameCount, shortened: sourceHeadShortened || sourceShortened || sourceFrameCount < statedSourceCount };
	}
	const timelineStartFrame = ticks(authored.start, { num: sampleRate, den: 1 });
	const durationFrames = ticks(end, { num: sampleRate, den: 1 }) - timelineStartFrame;
	const sourceRate = Number(source.sampleRate);
	const sourceStartFrame = secondsToSampleFrame(authored.sourceStart, sourceRate);
	const sourceEnd = addRationals(authored.sourceStart, authored.audioPlayback?.sourceDuration ?? authored.duration);
	const statedSourceCount = secondsToSampleFrame(sourceEnd, sourceRate) - sourceStartFrame;
	const sourceDurationFrames = Math.min(statedSourceCount, Number(source.frameCount) - sourceStartFrame);
	const retainedDuration = sourceDurationFrames < statedSourceCount && sourceDurationFrames > 0
		? roundRational(BigInt(durationFrames) * BigInt(sourceDurationFrames), statedSourceCount, 'enclosingStart') : durationFrames;
	const playback = authored.audioPlayback;
	if (retainedDuration <= 0 || sourceDurationFrames <= 0) return null;
	return { id, kind: 'audio', title: authored.name, sourceId: source.id, timelineStartFrame, durationFrames: retainedDuration,
		sourceStartFrame, sourceDurationFrames, ...(authored.inverted ? { inverted: true } : {}),
		...(playback ? { speedRatio: playback.speedRatio, linkPitchAndTempo: playback.linkPitchAndTempo } : {}),
		shortened: sourceDurationFrames < statedSourceCount };
}

function ticks(time: Rational, rate: Rational, policy: 'point' | 'enclosingEnd' = 'point'): number {
	const value = multiplyRationals(time, rate);
	return roundRational(value.num, value.den, policy === 'enclosingEnd' ? 'enclosingEnd' : 'point');
}

function exactTime(time: Rational): ExactSourceTime { return { numerator: BigInt(time.num), denominator: BigInt(time.den) }; }

function rebaseEdlCameraOrigin(clip: TimelineInterchangeClip, source: Readonly<Record<string, unknown>>): TimelineInterchangeClip {
	const characteristics = source.characteristics as Readonly<Record<string, unknown>> | undefined;
	const origin = characteristics?.startTimecode as Readonly<Record<string, unknown>> | undefined;
	if (!origin) return clip;
	const rate = source.frameRate as Rational;
	const originFrames = sequenceTimecodeToFrameCount({ negative: origin.negative === true, hours: Number(origin.hours),
		minutes: Number(origin.minutes), seconds: Number(origin.seconds), frames: Number(origin.frames) }, rate, origin.dropFrame === true);
	return { ...clip, sourceStart: subtractRationals(clip.sourceStart, divideRationals(originFrames, rate)) };
}
