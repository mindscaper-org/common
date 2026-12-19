/* SPDX-License-Identifier: AGPL-3.0-only */

import { childElement, childElements, walkXml, type XmlElement } from './dawproject-xml.ts';
import type { ArdourSessionTime } from './ardour-tempo-clock.ts';
import { subtractRationals, compareRationals } from './timeline-time.ts';
import { timelineImportIssue, timelineInterchangeMediaName, type TimelineInterchangeDocument,
	type TimelineInterchangeTrack, type TimelineInterchangeMedia, type TimelineInterchangeClip } from './timeline-interchange-types.ts';

export function readArdourMidiTrack(root: XmlElement, route: XmlElement, playlists: readonly XmlElement[],
	sources: ReadonlyMap<string, XmlElement>, media: Map<string, TimelineInterchangeMedia>,
	selected: Set<XmlElement>, time: ArdourSessionTime, issues: TimelineInterchangeDocument['issues'][number][]): TimelineInterchangeTrack {
	const id = required(route, 'id'), name = route.attributes.name ?? '';
	const playlistId = route.attributes['midi-playlist'];
	const candidates = playlists.filter(node => playlistId ? node.attributes.id === playlistId : node.attributes['orig-track-id'] === id);
	if (candidates.length > 1) throw new SyntaxError('Ardour active MIDI playlist is ambiguous.');
	const playlist = candidates[0];
	if (playlist) selected.add(playlist);
	else if (playlistId) issues.push(timelineImportIssue('ardour', 'midi-playlist-unavailable',
		'An Ardour MIDI track retains its mixer settings with an empty playlist because its selected playlist is missing.', 'omitted', { trackId: id, playlistId }));
	const clips: TimelineInterchangeClip[] = [];
	const control = (owner: XmlElement, key: string, fallback: number): number => {
		const value = childElements(owner, 'Controllable').find(node => node.attributes.name === key)?.attributes.value;
		return value === undefined ? fallback : finite(value);
	};
	const flag = (value: string | undefined) => ['1', 'yes', 'true'].includes(value ?? '');
	const gain = childElements(route, 'Processor').filter(node => ['amp', 'trim'].includes(node.attributes.type ?? ''))
		.reduce((value, node) => value * control(node, 'gaincontrol', 1), 1);
	const track: TimelineInterchangeTrack = { id, name, kind: 'audio', midi: true, clips, gain,
		pan: control(childElement(route, 'Pannable') ?? route, 'pan-azimuth', 0.5) * 2 - 1,
		mute: control(route, 'mute', 0) !== 0 || flag(route.attributes.muted) || route.attributes.active === 'no'
			|| flag(childElement(route, 'MuteMaster')?.attributes.muted),
		solo: control(route, 'solo', 0) !== 0 || flag(route.attributes['self-solo'] ?? route.attributes.soloed) };
	if (gain < 0 || Math.abs(track.pan ?? 0) > 1) throw new RangeError('Invalid Ardour MIDI mixer controls.');
	if (!playlist || !childElements(playlist, 'Region').length) return track;
	const clock = time.tempo;
	if (!clock) {
		issues.push(timelineImportIssue('ardour', 'midi-timing-omitted', 'MIDI regions need a usable session clock.', 'omitted', { reason: time.tempoProblem }));
		return track;
	}
	for (const region of childElements(playlist, 'Region')) {
		const sourceId = region.attributes['source-0'];
		const source = sourceId ? sources.get(sourceId) : undefined;
		const path = source?.attributes.type === 'midi' ? source.attributes.name : undefined;
		const mediaId = sourceId ? `midi:${sourceId}` : `midi-unbound:${id}:${clips.length}`;
		const start = time.position(required(region, 'position'));
		const length = required(region, 'length');
		const anchor = /^[ab]\d+@([ab]\d+)$/u.exec(length)?.[1];
		if (!anchor) throw new RangeError('Unsupported Ardour MIDI length.');
		const duration = time.duration(length, start);
		const sourceStart = required(region, 'start');
		if (!/^[ab]\d+$/u.test(sourceStart)) throw new RangeError('Unsupported Ardour MIDI source start.');
		const trim = time.duration(sourceStart, start, 'before');
		const sourceTick = clock.tickAt(subtractRationals(start, trim));
		if (duration.num <= 0 || trim.num < 0 || compareRationals(time.position(anchor), start) !== 0) throw new RangeError('Invalid Ardour MIDI region range or anchor.');
		if (!media.has(mediaId)) media.set(mediaId, path
			? { id: mediaId, name: timelineInterchangeMediaName(path), kind: 'audio', midi: true,
				path: /[\\/]/u.test(path) ? path : `interchange/${root.attributes.name ?? ''}/midifiles/${path}`, aliases: [path, `midifiles/${path}`] }
			: { id: mediaId, name: sourceId ? `Missing Ardour MIDI source ${sourceId}` : 'Missing Ardour MIDI source',
				kind: 'audio', midi: true, path: '', missingSourceRecord: true });
		clips.push({ id: region.attributes.id ?? `midi-${clips.length}`, name: region.attributes.name ?? '', mediaId, start, duration, sourceStart: trim,
			muted: flag(region.attributes.muted), midiFileTiming: { sourceTick, tempos: clock.points } });
	}
	if ([...walkXml(route)].some(node => node.name === 'Processor' || node.name === 'AutomationList')) {
		issues.push(timelineImportIssue('ardour', 'midi-processing-omitted', 'MIDI instrument rendering and channel filtering use the default synthesizer; serialized processors and supported strip automation are retained separately.'));
	}
	return track;
}

function required(node: XmlElement, key: string): string {
	const value = node.attributes[key];
	if (!value) throw new SyntaxError(`Ardour MIDI ${node.name} requires ${key}.`);
	return value;
}
function finite(value: string): number {
	if (!value.trim() || !Number.isFinite(Number(value))) throw new RangeError('Invalid Ardour MIDI number.');
	return Number(value);
}
