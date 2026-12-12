/* SPDX-License-Identifier: AGPL-3.0-only */

import { divideRationals, normalizeRational, type Rational } from './timeline-time.ts';
import { parseSequenceTimecode, sequenceTimecodeToFrameCount } from './sequence-timecode.ts';
import { timelineImportIssue, TIMELINE_INTERCHANGE_MAXIMUM_ITEMS, type TimelineInterchangeDocument,
	type TimelineInterchangeTrack, type TimelineInterchangeMedia } from './timeline-interchange-types.ts';

interface Event {
	readonly id: string;
	readonly reel: string;
	readonly kind: 'video' | 'audio';
	readonly sourceIn: number;
	readonly sourceOut: number;
	readonly recordIn: number;
	readonly recordOut: number;
	readonly sourceChannels?: readonly number[];
	name: string;
	path: string;
	sourceFile?: string;
	sourceOffset?: Rational;
}

const GENERATOR_REELS = new Set(['BL', 'BLACK', 'BARS']);

export function parseEdlTimeline(text: string, requestedRate?: Rational): TimelineInterchangeDocument {
	text = text.replaceAll(/\r\n?/gu, '\n');
	const dropFrame = /^FCM:\s*DROP FRAME\s*$/imu.test(text);
	const declaredRate = text.match(/^\*?\s*(?:FPS|FRAME RATE):\s*(\d+)(?:\/(\d+))?\s*$/imu);
	const rate = normalizeRational(requestedRate ?? (declaredRate
		? { num: Number(declaredRate[1]), den: Number(declaredRate[2] ?? 1) }
		: dropFrame ? { num: 30000, den: 1001 } : { num: 30, den: 1 }));
	if (rate.num <= 0) throw new RangeError('An EDL rate must be positive.');
	const issues: TimelineInterchangeDocument['issues'][number][] = [];
	if (!requestedRate && !declaredRate) issues.push(timelineImportIssue('edl', 'rate-assumed',
		`CMX3600 does not declare a frame rate; ${rate.num}/${rate.den} was used.`, 'converted', { rate }));
	const events: Event[] = [];
	let previous: Event[] = [];
	let splitRowsRemaining = 0;
	let outgoingAnchor: { readonly number: string; readonly selector: string } | null = null;
	let incomingTransition = false;
	for (const line of text.split('\n')) {
		if (/^\s*SPLIT:?\s+(?:AUDIO|VIDEO)\s+DELAY\s*=/iu.test(line)) {
			// The two following records place audio and picture independently and share their comments.
			previous = [];
			splitRowsRemaining = 2;
			continue;
		}
		if (/^\s*\d+\s/u.test(line)) {
			const match = line.trim().match(/^(\d+)\s+(\S+)\s+(\S+)\s+(C|D|W\d+)(?:\s+\d+)?\s+(\d{2}:\d{2}:\d{2}[:;]\d{2})\s+(\d{2}:\d{2}:\d{2}[:;]\d{2})\s+(\d{2}:\d{2}:\d{2}[:;]\d{2})\s+(\d{2}:\d{2}:\d{2}[:;]\d{2})$/u);
			if (!match) throw new TypeError('Malformed CMX3600 event record.');
			const frame = (value: string) => sequenceTimecodeToFrameCount(parseSequenceTimecode(value, rate, dropFrame), rate, dropFrame);
			const sourceIn = frame(match[5]!), sourceOut = frame(match[6]!);
			const recordIn = frame(match[7]!), recordOut = frame(match[8]!);
			if (outgoingAnchor && (match[1] !== outgoingAnchor.number || match[3] !== outgoingAnchor.selector || match[4] === 'C')) {
				throw new RangeError('An EDL event requires positive ranges.');
			}
			incomingTransition = outgoingAnchor !== null;
			outgoingAnchor = null;
			if (match[4] === 'C' && sourceOut === sourceIn && recordOut === recordIn) {
				// The outgoing half of a numbered dissolve or wipe is a zero-length anchor.
				outgoingAnchor = { number: match[1]!, selector: match[3]! };
				previous = [];
				continue;
			}
			if (sourceOut <= sourceIn || recordOut <= recordIn) throw new RangeError('An EDL event requires positive ranges.');
			if (sourceOut - sourceIn !== recordOut - recordIn) issues.push(timelineImportIssue('edl', 'retime-omitted', 'Unequal source and record durations are imported at record duration with unity playback.'));
			if (match[4] !== 'C') issues.push(timelineImportIssue('edl', 'transition-omitted', 'EDL transitions are imported as cuts.'));
			if (match[2]!.toUpperCase() === 'BARS') issues.push(timelineImportIssue('edl', 'generator-omitted', 'EDL color bars are omitted; their record range remains a gap.'));
			const kinds: Event['kind'][] = [];
			const selector = match[3] === 'B' ? 'AV' : match[3]!;
			const numberedAudio = /^A([1-4])(?:\/V)?$/u.exec(selector);
			const sourceChannel = match[3] === 'B' ? 0 : numberedAudio ? Number(numberedAudio[1]) - 1 : undefined;
			const sourceChannels = selector === 'AA' || selector === 'AA/V' ? [0, 1]
				: sourceChannel === undefined ? undefined : [sourceChannel];
			if (selector.includes('V')) kinds.push('video');
			if (selector.includes('A')) kinds.push('audio');
			if (!kinds.length) throw new TypeError('An EDL event has an unsupported track selector.');
			if (events.length + kinds.length > TIMELINE_INTERCHANGE_MAXIMUM_ITEMS) throw new RangeError('EDL event limit exceeded.');
			if (splitRowsRemaining > 0) splitRowsRemaining--;
			else previous = [];
			for (const kind of kinds) {
				const event: Event = { id: `${match[1]}-${kind}-${events.length}`, reel: match[2]!, kind, sourceIn, sourceOut, recordIn, recordOut, name: match[2]!, path: match[2]!,
					...(kind === 'audio' && sourceChannels ? { sourceChannels } : {}) };
				events.push(event);
				previous.push(event);
			}
		} else if (previous.length) {
			const clipName = incomingTransition ? line.match(/^\*\s*TO CLIP NAME:\s*(.+?)\s*$/iu)
				: line.match(/^\*\s*FROM CLIP NAME:\s*(.+?)\s*$/iu);
			const sourceFile = incomingTransition ? line.match(/^\*\s*(?:TO FILE|TO CLIP):\s*(.+?)\s*$/iu)
				: line.match(/^\*\s*(?:SOURCE FILE|FROM FILE|FROM CLIP):\s*(.+?)\s*$/iu);
			const sourceOffset = line.match(/^\*\s*SCAPE SOURCE OFFSET:\s*(\d+)\/(\d+)\s*$/iu);
			if (clipName) for (const event of previous) { event.name = clipName[1]!; event.path = clipName[1]!; }
			if (sourceFile) for (const event of previous) event.sourceFile = sourceFile[1]!;
			if (sourceOffset) {
				const offset = normalizeRational({ num: Number(sourceOffset[1]), den: Number(sourceOffset[2]) },
					{ maximumDenominator: Number.MAX_SAFE_INTEGER });
				for (const event of previous) event.sourceOffset = offset;
			}
			if (/^M2\s/u.test(line)) issues.push(timelineImportIssue('edl', 'motion-omitted', 'EDL M2 motion records are omitted.'));
		}
	}
	if (outgoingAnchor) throw new RangeError('An EDL event requires positive ranges.');
	if (!events.length) throw new TypeError('The EDL contains no supported event records.');
	const declaredStart = text.match(/^\*\s*SEQUENCE START:\s*(\d+)\s*$/imu);
	const startFrameCount = declaredStart ? Number(declaredStart[1])
		: events.reduce((minimum, event) => Math.min(minimum, event.recordIn), Number.MAX_SAFE_INTEGER);
	if (!Number.isSafeInteger(startFrameCount) || events.some(event => event.recordIn < startFrameCount)) throw new RangeError('EDL sequence origin must precede its events.');
	const seconds = (frames: number) => divideRationals(frames, rate);
	const tracks: TimelineInterchangeTrack[] = [];
	const media = new Map<string, TimelineInterchangeMedia>();
	for (const kind of ['video', 'audio'] as const) {
		const clips: TimelineInterchangeTrack['clips'][number][] = [];
		for (const event of events.filter(event => event.kind === kind)) {
			if (GENERATOR_REELS.has(event.reel.toUpperCase())) continue;
			const path = event.sourceFile ?? event.path;
			const channels = event.sourceChannels;
			const sourceKind = channels ? `audio-channel-${channels.map(channel => channel + 1).join(',')}` : kind;
			const mediaId = `${sourceKind}:${path}`;
			if (!media.has(mediaId)) media.set(mediaId, { id: mediaId, path, name: event.name, kind, rate,
				...(channels ? { channelIndices: channels } : {}) });
			clips.push({ id: event.id, name: event.name, mediaId, start: seconds(event.recordIn - startFrameCount),
				duration: seconds(event.recordOut - event.recordIn), sourceStart: event.sourceOffset ?? seconds(event.sourceIn),
				...(event.sourceOffset ? { sourceStartClock: 'media' as const } : {}) });
		}
		if (clips.length) tracks.push({ id: kind, name: kind === 'video' ? 'Video' : 'Audio', kind, clips });
	}
	return { format: 'edl', title: text.match(/^TITLE:\s*(.*?)\s*$/imu)?.[1] || 'EDL timeline', sampleRate: 48000, rate, dropFrame, startFrameCount, tracks, media: [...media.values()], issues };
}
