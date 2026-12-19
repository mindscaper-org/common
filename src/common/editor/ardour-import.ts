/* SPDX-License-Identifier: AGPL-3.0-only */

import { parseXmlDocument, childElement, childElements, type XmlElement } from './dawproject-xml.ts';
import { addRationals, compareRationals, type Rational } from './timeline-time.ts';
import { createArdourSessionTime } from './ardour-tempo-clock.ts';
import { ardourMetadata } from './native-daw-import-metadata.ts';
import { ardourMixStrip } from './ardour-import-mix.ts';
import { indexArdourOutputPorts } from './ardour-output-port-map.ts';
import { ardourAudioMedia, readArdourAudioViews } from './ardour-import-audio-views.ts';
import { readArdourAudioRegion } from './ardour-import-audio-regions.ts';
import { readArdourMidiTrack } from './ardour-import-midi.ts';
import { ardourRouteHasFlag } from './ardour-route-flags.ts';
import { timelineImportIssue, TIMELINE_INTERCHANGE_MAXIMUM_BYTES,
	TIMELINE_INTERCHANGE_MAXIMUM_ITEMS, type TimelineInterchangeDocument, type TimelineInterchangeTrack,
	type TimelineInterchangeClip, type TimelineInterchangeMedia, type TimelineInterchangeStrip } from './timeline-interchange-types.ts';

/** Ardour Session snapshots with audio and musical timing. */
export function parseArdourDocument(text: string): TimelineInterchangeDocument {
	const root = parseXmlDocument(text, { maximumBytes: TIMELINE_INTERCHANGE_MAXIMUM_BYTES, maximumDepth: 64,
		maximumElements: TIMELINE_INTERCHANGE_MAXIMUM_ITEMS, maximumTextBytes: 2 * 1024 * 1024 }, { allowedSimpleDoctype: 'Session' });
	if (root.name !== 'Session') throw new SyntaxError('An Ardour session must start with <Session>.');
	const sampleRate = integer(root.attributes['sample-rate'], 'sample rate', 1);
	const title = root.attributes.name ?? '';
	const time = createArdourSessionTime(root, sampleRate);
	const issues: TimelineInterchangeDocument['issues'][number][] = [];
	const omit = (code: string, message: string) => { issues.push(timelineImportIssue('ardour', code, message)); };
	const sourceNodes = new Map<string, XmlElement>();
	for (const source of childElements(childElement(root, 'Sources') ?? root, 'Source')) {
		const id = required(source, 'id');
		if (sourceNodes.has(id)) throw new SyntaxError('Duplicate Ardour source ID.');
		sourceNodes.set(id, source);
	}
	const playlists = childElements(childElement(root, 'Playlists') ?? root, 'Playlist');
	const playlistsById = new Map<string, XmlElement>();
	for (const playlist of playlists) {
		if (!playlist.attributes.id) continue;
		if (playlistsById.has(playlist.attributes.id)) throw new SyntaxError('Duplicate Ardour playlist ID.');
		playlistsById.set(playlist.attributes.id, playlist);
	}
	const media = new Map<string, TimelineInterchangeMedia>();
	const routes = childElements(childElement(root, 'Routes') ?? root, 'Route');
	const outputPorts = indexArdourOutputPorts(routes, playlists, playlistsById);
	const tracks: TimelineInterchangeTrack[] = [];
	const buses: NonNullable<TimelineInterchangeDocument['buses']>[number][] = [];
	let master: TimelineInterchangeStrip | undefined;
	const routeIds = new Set<string>();
	const selectedPlaylists = new Set<XmlElement>();
	const sorted = routes.map((route, index) => ({ route, order: Number(childElement(route, 'PresentationInfo')?.attributes.order
		?? /(?:^|:)editor=(\d+)/u.exec(route.attributes['order-keys'] ?? '')?.[1] ?? index) }));
	sorted.sort((a, b) => a.order - b.order);
	for (const { route } of sorted) {
		const io = childElement(route, 'IO');
		const id = route.attributes.id ?? required(io ?? route, 'id');
		if (routeIds.has(id)) throw new SyntaxError('Duplicate Ardour route ID.');
		routeIds.add(id);
		if (ardourRouteHasFlag(route, 'MonitorOut')) {
			const hasMonitorProcessing = route.children.some(({ name }) => !['PresentationInfo', 'IO', 'Comment'].includes(name))
				|| (io?.attributes.gain !== undefined && Number(io.attributes.gain) !== 1)
				|| io?.children.some(({ name }) => name === 'Panner' || name === 'StreamPanner');
			if (hasMonitorProcessing) omit('monitor-processing-omitted', 'Monitor processing is not imported.');
			continue;
		}
		const { mainMuteBus, ...mix } = ardourMixStrip(route, time, sampleRate, issues, outputPorts);
		if (mainMuteBus) buses.push(mainMuteBus);
		if (ardourRouteHasFlag(route, 'MasterOut')) { master = mix; continue; }
		if (route.attributes['default-type'] === 'midi') {
			tracks.push({ ...readArdourMidiTrack(root, route, playlists, sourceNodes, media, selectedPlaylists, time, issues), ...mix }); continue;
		}
		const disk = childElement(route, 'Diskstream') ?? childElements(childElement(root, 'DiskStreams') ?? root, 'AudioDiskstream')
			.find(node => node.attributes.id === route.attributes['diskstream-id']);
		if (!disk && route.attributes['diskstream-id']) throw new ReferenceError('Ardour diskstream is unavailable.');
		const modernPlaylistId = route.attributes['audio-playlist'], playlistId = modernPlaylistId ?? disk?.attributes.playlist;
		const modernPlaylist = modernPlaylistId ? playlistsById.get(modernPlaylistId) : undefined;
		const candidates = playlistId ? modernPlaylistId ? (modernPlaylist ? [modernPlaylist] : [])
			: playlists.filter(node => node.attributes.name === playlistId)
			: playlists.filter(node => node.attributes['orig-track-id'] === id || node.attributes.name === route.attributes.name);
		if (candidates.length > 1) throw new SyntaxError('Ardour active playlist is ambiguous.');
		const selectedPlaylist = candidates[0];
		if (selectedPlaylist) selectedPlaylists.add(selectedPlaylist);
		else if (!disk && !modernPlaylistId) {
			buses.push({ id, name: route.attributes.name ?? '', ...mix }); continue;
		}
		if (!selectedPlaylist && modernPlaylistId) issues.push(timelineImportIssue('ardour', 'audio-playlist-unavailable',
			'An Ardour audio track retains its mixer settings with an empty playlist because its selected playlist is missing.', 'omitted', { trackId: id, playlistId: modernPlaylistId }));
		// Ardour 2 does not serialize empty playlists; the diskstream retains their name.
		const playlist: XmlElement = selectedPlaylist ?? { name: 'Playlist', attributes: { name: playlistId ?? '' }, children: [], text: '' };
		if (playlist.attributes.type === 'midi') { omit('midi-omitted', 'MIDI playlists are not imported.'); continue; }
		const clips: TimelineInterchangeClip[] = [];
		const splitTracks = new Map<number, TimelineInterchangeClip[]>();
		for (const [regionIndex, region] of childElements(playlist, 'Region').entries()) {
			if (region.attributes.type === 'midi') { omit('midi-omitted', 'MIDI regions are not imported.'); continue; }
			const edit = readArdourAudioRegion(region, region.attributes.id ?? `region-${regionIndex}`, time, sampleRate, issues);
			if (!edit) continue;
			const views = readArdourAudioViews(region, sourceNodes);
			if (views.some(view => 'path' in view) && (numeric(region.attributes.stretch, 1) !== 1 || numeric(region.attributes.shift, 1) !== 1)) {
				issues.push(timelineImportIssue('ardour', 'rendered-region-converted',
					'A stretched or pitch-shifted region uses its rendered Ardour recording as an audio cut.', 'converted'));
			}
			for (const [index, view] of views.entries()) {
				const source = ardourAudioMedia(view, title, id, regionIndex, index);
				if (!media.has(source.id)) media.set(source.id, source);
				const clip: TimelineInterchangeClip = { ...edit, mediaId: source.id, gain: edit.gain * view.gain };
				if (views.length === 1) clips.push(clip);
				else { if (!splitTracks.has(index)) splitTracks.set(index, []); splitTracks.get(index)!.push(clip); }
			}
			if (views.length > 1) issues.push(timelineImportIssue('ardour', 'split-stereo-converted', 'Separate stereo source channels become parallel left and right audio tracks.', 'converted'));
			if (views.some(view => view.gain !== 1)) issues.push(timelineImportIssue('ardour', 'source-gain-converted', 'Source gain is retained in each clip; independent stereo channel gains use parallel left and right tracks.', 'converted'));
		}
		if ([clips, ...splitTracks.values()].some(hasOverlaps)) omit('layering-omitted', 'Region layer priorities and crossfades are omitted; overlapping cuts play additively.');
		const { gain = 1, pan = 0 } = mix;
		const oldPanners = io ? childElements(childElement(io, 'Panner') ?? io, 'StreamPanner') : [];
		if (oldPanners.length > 1) omit('channel-pan-omitted', 'Independent legacy channel panners are replaced by centered stereo balance.');
		if (pan < -1 || pan > 1 || gain < 0) throw new RangeError('Ardour track gain or pan is invalid.');
		const name = route.attributes.name ?? io?.attributes.name ?? playlist.attributes.name ?? '';
		const monitorReceiver = outputPorts.inputMonitorReceiver(route);
		if (monitorReceiver) {
			buses.push({ id: monitorReceiver, name, channelCount: 2, ...mix });
			tracks.push({ id, name: `${name} (edit lane)`, kind: 'audio', clips, output: monitorReceiver, passThroughRouteChannels: true,
				opaqueExtensions: mix.opaqueExtensions });
			issues.push(timelineImportIssue('ardour', 'input-monitoring-converted',
				'The input-monitored audio track uses a mixer group for its saved controls. Its empty edit lane is routed to that group.',
				'converted', { routeId: id }));
			continue;
		}
		if (splitTracks.size) buses.push({ id, name, channelCount: 2, ...mix });
		const leafMix = splitTracks.size ? { gain: 1, pan: 0, mute: false, solo: false, output: id } : mix;
		if (clips.length || !splitTracks.size) tracks.push({ id: splitTracks.size ? `${id}:mono` : id, name, kind: 'audio', clips, ...leafMix });
		for (const [index, clips] of splitTracks) tracks.push({ id: `${id}:${index}`, name: `${name} (${index === 0 ? 'L' : 'R'})`,
			kind: 'audio', clips, ...leafMix, pan: index === 0 ? -1 : 1 });

	}
	if (playlists.length > selectedPlaylists.size) omit('alternate-playlists-omitted', 'Only active audio and MIDI playlists are imported.');
	for (const name of ['RouteGroups']) if (childElement(root, name)?.children.length) omit(`${name.toLowerCase()}-omitted`, `Ardour ${name} authoring is not imported.`);
	return { format: 'ardour', title, sampleRate, ...ardourSequenceClock(root, issues),
		tracks, buses, master, ...ardourMetadata(root, time, sampleRate, issues), media: [...media.values()], issues };
}

function integer(value: string | undefined, label: string, minimum = 0): number {
	if (!value || !/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) throw new RangeError(`Ardour ${label} must be a safe integer.`);
	return Number(value);
}
function numeric(value: string | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	if (!value.trim() || !Number.isFinite(Number(value))) throw new RangeError('Ardour control must be finite.');
	return Number(value);
}
function required(node: XmlElement, name: string): string {
	const value = node.attributes[name];
	if (!value) throw new SyntaxError(`Ardour ${node.name} requires ${name}.`);
	return value;
}
function hasOverlaps(clips: readonly TimelineInterchangeClip[]): boolean {
	let end: Rational = { num: 0, den: 1 };
	for (const clip of [...clips].sort((a, b) => compareRationals(a.start, b.start))) {
		if (compareRationals(clip.start, end) < 0) return true;
		end = addRationals(clip.start, clip.duration);
	}
	return false;
}

const DEFAULT_RATE: Rational = { num: 30, den: 1 };
const ARDOUR_TIMECODE_RATES: ReadonlyMap<string, Rational> = new Map([
	['timecode_23976', { num: 24000, den: 1001 }], ['timecode_24', { num: 24, den: 1 }],
	['timecode_24976', { num: 25000, den: 1001 }], ['timecode_25', { num: 25, den: 1 }],
	['timecode_2997', { num: 30000, den: 1001 }], ['timecode_2997drop', { num: 30000, den: 1001 }],
	['timecode_30', DEFAULT_RATE], ['timecode_5994', { num: 60000, den: 1001 }], ['timecode_60', { num: 60, den: 1 }],
]);

function ardourSequenceClock(root: XmlElement, issues: TimelineInterchangeDocument['issues'][number][]):
	Pick<TimelineInterchangeDocument, 'rate' | 'dropFrame' | 'startFrameCount'> {
	const config = childElement(root, 'Config');
	const options = new Map(config ? childElements(config, 'Option').map(({ attributes }) => [attributes.name, attributes.value]) : []);
	const format = options.get('timecode-format');
	const rate = format === undefined ? undefined : ARDOUR_TIMECODE_RATES.get(format);
	if (!rate) issues.push(timelineImportIssue('ardour', 'sequence-clock-converted',
		'The sequence clock uses 30 fps with a zero timecode origin because this session has no supported timecode standard.', 'converted'));
	else if (Number(options.get('video-pullup') ?? 0) !== 0 || Number(options.get('timecode-offset') ?? 0) !== 0) {
		issues.push(timelineImportIssue('ardour', 'sequence-clock-converted',
			'The sequence keeps the saved timecode standard with a zero origin. Video pull-up and the internal clock offset are omitted.', 'converted'));
	}
	return { rate: rate ?? DEFAULT_RATE, dropFrame: format === 'timecode_2997drop', startFrameCount: 0 };
}
