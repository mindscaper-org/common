/* SPDX-License-Identifier: AGPL-3.0-only */

import { parseXmlDocument, childElements, type XmlElement } from './dawproject-xml.ts';
import { normalizeProjectSampleRate } from './project-sample-rate.ts';
import { AUDIO_EDITOR_TIMELINE_ANNOTATION_LIMITS, isTimelineAnnotationNameValid } from './timeline-annotation.ts';
import { secondsToSampleFrame } from './timeline-time.ts';
import { hindenburgTime, hindenburgRequired, hindenburgNumber, hindenburgGain, hindenburgFlag,
	hindenburgMediaPath, hindenburgChild, hindenburgLocalNames } from './hindenburg-import-values.ts';
import { timelineImportIssue, TIMELINE_INTERCHANGE_MAXIMUM_BYTES, TIMELINE_INTERCHANGE_MAXIMUM_DEPTH,
	TIMELINE_INTERCHANGE_MAXIMUM_ITEMS, type TimelineInterchangeDocument, type TimelineInterchangeTrack,
	type TimelineInterchangeClip, type TimelineInterchangeMedia } from './timeline-interchange-types.ts';
import { clamp as clampNumber } from '../foundation/number-clamp.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

const REGION_ATTRIBUTES = new Set(['Ref', 'Name', 'Start', 'Length', 'Offset', 'Gain', 'ClipGain', 'Muted', 'FadeIn', 'FadeOut', 'IsMusic', 'UseTranscription']);

/** Observed Lite/PRO/Narrator NHSX audio cuts. No vendor implementation or DSP is bundled. */
export function parseHindenburgDocument(text: string): TimelineInterchangeDocument {
	const root = hindenburgLocalNames(parseXmlDocument(text, { maximumBytes: TIMELINE_INTERCHANGE_MAXIMUM_BYTES,
		maximumDepth: TIMELINE_INTERCHANGE_MAXIMUM_DEPTH, maximumElements: TIMELINE_INTERCHANGE_MAXIMUM_ITEMS,
		maximumTextBytes: 2 * 1024 * 1024 }, { allowedSimpleDoctype: 'Session' }));
	if (root.name !== 'Session') throw new SyntaxError('A Hindenburg session must start with <Session>.');
	const sampleRate = normalizeProjectSampleRate(hindenburgNumber(hindenburgRequired(root, 'Samplerate')));
	const pool = hindenburgChild(root, 'AudioPool', true)!;
	const trackRoot = hindenburgChild(root, 'Tracks', true)!;
	const info = hindenburgChild(root, 'Info');
	const issues: TimelineInterchangeDocument['issues'][number][] = [];
	const reported = new Set<string>();
	const report = (code: string, message: string, converted = false) => {
		if (reported.has(code)) return;
		reported.add(code);
		issues.push(timelineImportIssue('hindenburg', code, message, converted ? 'converted' : 'omitted'));
	};
	const unknownChildren = (node: XmlElement, allowed: readonly string[]) => {
		for (const child of node.children) if (!allowed.includes(child.name)) {
			report('unknown-element-omitted', `Unsupported Hindenburg elements, including ${child.name}, are not imported.`);
		}
	};
	const poolPath = hindenburgMediaPath(pool.attributes.Path ?? '');
	const media = new Map<string, TimelineInterchangeMedia>();
	for (const file of childElements(pool, 'File')) {
		const id = hindenburgRequired(file, 'Id');
		if (media.has(id)) throw new SyntaxError('Duplicate Hindenburg source ID.');
		const name = hindenburgRequired(file, 'Name');
		const namePath = hindenburgMediaPath(name);
		const relative = file.attributes.Path ? hindenburgMediaPath(file.attributes.Path) : namePath;
		const path = hindenburgMediaPath([poolPath, relative].filter(Boolean).join('/'));
		const channelCount = Number(file.attributes.Channels);
		media.set(id, { id, name, path, kind: 'audio',
			...(!!(isSafeIntegerInRange(channelCount, 1, 64)) && { channelCount }),
			...(!!file.attributes.Duration && { duration: hindenburgTime(file.attributes.Duration) }) });
		if (hindenburgChild(file, 'Transcription')) report('transcription-omitted', 'Source transcripts and speaker alignment are not imported.');
		const metadata = hindenburgChild(file, 'MetaData');
		if (metadata && Object.keys(metadata.attributes).some(key => key !== 'OriginalPath')) report('metadata-omitted', 'Metadata other than the session title is not imported.');
		if (Object.keys(file.attributes).some(key => !['Id', 'Name', 'Path', 'Duration', 'Channels', 'Leq', 'Dyn'].includes(key))) {
			report('source-controls-omitted', 'Additional Hindenburg source controls are not imported.');
		}
		unknownChildren(file, ['MetaData', 'Transcription']);
	}
	const tracks: TimelineInterchangeTrack[] = [];
	for (const [index, track] of childElements(trackRoot, 'Track').entries()) {
		if (track.attributes.Type && track.attributes.Type.toLowerCase() !== 'audio') {
			report('track-omitted', 'Non-audio Hindenburg tracks are not imported.'); continue;
		}
		const clips: TimelineInterchangeClip[] = [];
		for (const [regionIndex, region] of childElements(track, 'Region').entries()) {
			if (region.children.some(child => child.name === 'Region') || Object.keys(region.attributes).some(key => !REGION_ATTRIBUTES.has(key))) {
				report('region-omitted', 'Compound regions and regions with unsupported controls are not imported.'); continue;
			}
			const mediaId = hindenburgRequired(region, 'Ref');
			if (!media.has(mediaId)) media.set(mediaId, {
				id: mediaId, name: `Missing Hindenburg source ${mediaId}`, path: '', kind: 'audio', missingSourceRecord: true,
			});
			const duration = hindenburgTime(hindenburgRequired(region, 'Length'));
			if (duration.num <= 0) throw new RangeError('Hindenburg region length must be positive.');
			const fadeIn = hindenburgTime(region.attributes.FadeIn), fadeOut = hindenburgTime(region.attributes.FadeOut);
			clips.push({ id: `${index}:${regionIndex}`, name: region.attributes.Name ?? '', mediaId,
				start: hindenburgTime(region.attributes.Start), duration, sourceStart: hindenburgTime(region.attributes.Offset),
				gain: hindenburgGain(region.attributes.ClipGain ?? region.attributes.Gain), muted: hindenburgFlag(region.attributes.Muted), fadeIn, fadeOut });
			if (fadeIn.num || fadeOut.num) report('fade-curve-converted', 'Fade lengths are retained using the editor fade curve; Hindenburg fade curvature is not retained.', true);
			if (childElements(region, 'Fade').length) report('ducking-omitted', 'Hindenburg volume ramps and ducking envelopes are not imported; review affected clip levels.');
			unknownChildren(region, ['Fade']);
		}
		const pan = hindenburgNumber(track.attributes.Pan);
		if (pan !== 0) report('pan-law-converted', 'Pan direction is converted to the editor convention; Hindenburg stereo balance and pan law may sound different.', true);
		if (track.attributes.Volume !== undefined && track.attributes.Gain !== undefined) {
			report('track-gain-omitted', 'A track carrying both Volume and legacy Gain uses Volume; the additional gain control is not imported.');
		}
		tracks.push({ id: `track-${index}`, name: track.attributes.Name ?? '', kind: 'audio', clips,
			gain: hindenburgGain(track.attributes.Volume ?? track.attributes.Gain), pan: -clampNumber(pan, -1, 1),
			mute: hindenburgFlag(track.attributes.Muted), solo: hindenburgFlag(track.attributes.Solo) });
		if (hindenburgChild(track, 'Plugins')?.children.length) report('processing-omitted', 'Hindenburg plug-ins, voice profiles and other track processing are not imported.');
		unknownChildren(track, ['Region', 'Plugins']);
		if (Object.keys(track.attributes).some(key => !['Name', 'Volume', 'Gain', 'Pan', 'Muted', 'Solo', 'Rec', 'Type'].includes(key))) {
			report('track-controls-omitted', 'Additional Hindenburg track controls and routing are not imported.');
		}
	}
	if (info && Object.keys(info.attributes).some(key => key !== 'Title')) report('metadata-omitted', 'Metadata other than the session title is not imported.');
	const markers: NonNullable<TimelineInterchangeDocument['markers']>[number][] = [];
	for (const marker of hindenburgChild(root, 'Markers')?.children ?? []) {
		const { Id, Time, Name = '' } = marker.attributes;
		const name = Name.trim();
		// IDs 1 and 2 hold the editor's In/Out selection, including in translated sessions.
		if (marker.name === 'Marker' && /^[1-9]\d*$/u.test(Id ?? '') && Number(Id) >= 3 && Time
			&& isTimelineAnnotationNameValid(name) && markers.length < AUDIO_EDITOR_TIMELINE_ANNOTATION_LIMITS.maximumAnnotations) {
			try {
				markers.push({ name, frame: secondsToSampleFrame(hindenburgTime(Time), sampleRate) });
				continue;
			} catch { /* An unsupported marker clock does not affect the edited audio. */ }
		}
		report('markers-omitted', 'The Hindenburg In/Out selection and unsupported marker records are omitted.');
	}
	if (hindenburgChild(root, 'Clipboard')?.children.some(group => group.children.length)) report('clipboard-omitted', 'Clipboard audio and groups outside the timeline are not imported.');
	if (root.children.some(child => ['Document', 'TextItems', 'NavPoints'].includes(child.name))) report('document-omitted', 'Narrator manuscripts, EPUB documents and navigation alignment are not imported.');
	if (Object.keys(root.attributes).some(key => !['Version', 'Samplerate', 'Time', 'Name'].includes(key))) {
		report('session-controls-omitted', 'Additional Hindenburg session controls are not imported.');
	}
	unknownChildren(root, ['Info', 'AudioPool', 'Tracks', 'Clipboard', 'Markers', 'Document', 'TextItems', 'NavPoints']);
	unknownChildren(pool, ['File']);
	unknownChildren(trackRoot, ['Track']);
	report('sequence-clock-converted', 'Stored audio timestamps are rounded to the audio sample grid; the sequence clock uses 30 fps and a zero timecode origin.', true);
	return { format: 'hindenburg', title: info?.attributes.Title ?? root.attributes.Name ?? '', sampleRate,
		rate: { num: 30, den: 1 }, dropFrame: false, startFrameCount: 0, tracks, media: [...media.values()], markers, issues };
}
