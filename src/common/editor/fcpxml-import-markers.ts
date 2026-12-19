/* SPDX-License-Identifier: AGPL-3.0-only */

import type { XmlElement } from './dawproject-xml.ts';
import type { FcpxmlImportWindow } from './fcpxml-import-ranges.ts';
import { parseFcpxmlTime } from './fcpxml-rational-time.ts';
import { AUDIO_EDITOR_TIMELINE_ANNOTATION_LIMITS, isTimelineAnnotationNameValid } from './timeline-annotation.ts';
import { timelineImportIssue, type TimelineInterchangeDocument } from './timeline-interchange-types.ts';
import { addRationals, compareRationals, secondsToSampleFrame, subtractRationals, type Rational } from './timeline-time.ts';

const KNOWN_MARKER_OWNERS = new Set(['asset-clip', 'clip', 'sync-clip', 'audio', 'video', 'gap']);
type Marker = NonNullable<TimelineInterchangeDocument['markers']>[number];
type MarkerClock = Readonly<{ sourceStart: Rational; timelineStart: Rational; window: FcpxmlImportWindow }>;

export function fcpxmlItemHasMarkerClock(item: XmlElement): boolean {
	return KNOWN_MARKER_OWNERS.has(item.name) && !item.children.some(child => child.name === 'timeMap'
		|| (child.name === 'conform-rate' && child.attributes.scaleEnabled !== '0'));
}

export function createFcpxmlMarkerCollector(sampleRate: number) {
	const markers: Marker[] = [];
	let omitted = 0;
	let metadataOmitted = false;
	return {
		markers,
		add(node: XmlElement, clock: MarkerClock | null): void {
			const marker = clock && markers.length < AUDIO_EDITOR_TIMELINE_ANNOTATION_LIMITS.maximumAnnotations
				? projectMarker(node, clock, sampleRate) : null;
			if (marker === null) {
				omitted += 1;
				return;
			}
			markers.push(marker);
			metadataOmitted ||= node.name === 'chapter-marker' || Object.hasOwn(node.attributes, 'completed')
				|| Boolean(node.attributes.note || node.attributes.posterOffset);
		},
		appendIssues(issues: TimelineInterchangeDocument['issues'][number][]): void {
			if (omitted) issues.push(timelineImportIssue('fcpxml', 'markers-omitted',
				'FCPXML markers outside the visible edit or with unsupported placement or annotation data were omitted.', 'omitted', { count: omitted }));
			if (metadataOmitted) issues.push(timelineImportIssue('fcpxml', 'marker-metadata-omitted',
				'FCPXML marker names and visible timing were retained. Chapter, to-do, note and poster metadata have no equivalent in timeline annotations.'));
		},
	};
}

function projectMarker(node: XmlElement, clock: MarkerClock, sampleRate: number): Marker | null {
	const { start, duration, value } = node.attributes;
	const name = value?.trim();
	if (start === undefined || name === undefined || !isTimelineAnnotationNameValid(name)) return null;
	try {
		const at = addRationals(clock.timelineStart, subtractRationals(parseFcpxmlTime(start), clock.sourceStart));
		const length = parseFcpxmlTime(duration ?? '0s');
		const { start: head, end: tail } = clock.window;
		if (length.num < 0 || (tail && compareRationals(at, tail) >= 0)) return null;
		if (length.num === 0) {
			return compareRationals(at, head) < 0 ? null : { name, frame: secondsToSampleFrame(at, sampleRate) };
		}
		const end = addRationals(at, length);
		const visibleStart = compareRationals(at, head) < 0 ? head : at;
		const visibleEnd = tail && compareRationals(end, tail) > 0 ? tail : end;
		const frame = secondsToSampleFrame(visibleStart, sampleRate);
		const endFrame = secondsToSampleFrame(visibleEnd, sampleRate);
		return endFrame > frame ? { name, frame, endFrame } : null;
	} catch {
		// Invalid annotation clocks must not discard the containing edit.
		return null;
	}
}
