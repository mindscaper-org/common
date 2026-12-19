/* SPDX-License-Identifier: AGPL-3.0-only */

import { divideRationals, multiplyRationals, roundRational, type Rational } from './timeline-time.ts';
import { rationalFromDouble } from './dawproject-format.ts';
import { dawRecord, dawArray, dawInteger, dawNumber, dawText, dawBoolean, boundDawJson } from './native-daw-import-values.ts';
import { soundcraftClipEnvelope, soundcraftMixStrip, soundcraftAuxiliaryStrips } from './soundcraft-import-mix.ts';
import { soundcraftMetadata } from './native-daw-import-metadata.ts';
import { readSoundcraftMidi } from './soundcraft-import-midi.ts';
import { timelineImportIssue, timelineInterchangeMediaName, type TimelineInterchangeDocument, type TimelineInterchangeMedia,
	type TimelineInterchangeTrack, type TimelineInterchangeClip } from './timeline-interchange-types.ts';

/** SoundCraft's craft-scraft-format v1 JSON; no plug-in code or state is executed. */
export function parseSoundcraftDocument(text: string): TimelineInterchangeDocument {
	const root = dawRecord(JSON.parse(text.replace(/^\uFEFF/u, '')));
	boundDawJson(root);
	if (root.format_version !== 1 && root.format_version !== 0) throw new RangeError('Unsupported SoundCraft format_version.');
	const sampleRate = dawInteger(root.sample_rate, 'SoundCraft sample rate', 1);
	const seconds = (value: unknown): Rational => divideRationals(dawInteger(value, 'SoundCraft sample position'), sampleRate);
	const issues: TimelineInterchangeDocument['issues'][number][] = [];
	const omit = (code: string, message: string) => { issues.push(timelineImportIssue('soundcraft', code, message)); };
	const sources = new Map<string, TimelineInterchangeMedia>();
	for (const value of dawArray(root.sources)) {
		const source = dawRecord(value), id = sourceId(source.id);
		if (sources.has(id)) throw new SyntaxError('Duplicate SoundCraft source ID.');
		const path = dawText(source.path);
		const sampleRate = dawInteger(source.sample_rate, 'SoundCraft source sample rate', 1);
		const channelCount = source.channels === undefined ? undefined : dawInteger(source.channels, 'SoundCraft source channels', 1);
		sources.set(id, { id, path, name: timelineInterchangeMediaName(path, dawText(source.name)), kind: 'audio',
			sampleRate, channelCount, duration: divideRationals(dawInteger(source.frames, 'SoundCraft source frames', 1), sampleRate) });
	}
	const movies = soundcraftMovies(root.videos, issues);
	for (const movie of movies) sources.set(movie.id, movie);
	const used = new Set<string>(), trackIds = new Set<string>();
	const tracks: TimelineInterchangeTrack[] = [];
	for (const value of dawArray(root.tracks)) {
		const track = dawRecord(value), id = sourceId(track.id);
		if (trackIds.has(id)) throw new SyntaxError('Duplicate SoundCraft track ID.');
		trackIds.add(id);
		const midi = track.kind === 'Midi' || track.kind === 'Instrument';
		const video = track.kind === 'Video';
		if (['Aux', 'Master', 'Folder'].includes(dawText(track.kind))) continue;
		if (track.kind !== 'Audio' && !midi && !video) { omit('track-omitted', `The ${dawText(track.kind)} track is outside the audio, MIDI, and picture import profile.`); continue; }
		const playlists = dawArray(track.playlists);
		const active = dawInteger(track.active_playlist, 'SoundCraft active playlist');
		const activePlaylist = playlists[active];
		if (activePlaylist === undefined) issues.push(timelineImportIssue('soundcraft', 'active-playlist-unavailable',
			'A SoundCraft track retains its mixer settings with an empty playlist because its selected playlist is missing.', 'omitted', { trackId: id, playlistIndex: active }));
		else if (playlists.length > 1) omit('alternate-playlists-omitted', 'Only the active playlist of each track is imported.');
		const clips: TimelineInterchangeClip[] = [];
		const clipIds = new Set<string>();
		for (const value of activePlaylist === undefined ? [] : dawArray(dawRecord(activePlaylist).clips)) {
			const clip = dawRecord(value), clipId = sourceId(clip.id), content = dawRecord(clip.content);
			if (clipIds.has(clipId)) throw new SyntaxError('Duplicate SoundCraft clip ID.');
			clipIds.add(clipId);
			if (video) {
				if (!content.Video || dawBoolean(clip.muted) || dawNumber(clip.stretch, 1) !== 1) {
					omit('clip-omitted', 'A clip outside the plain picture cut profile was omitted.');
					continue;
				}
				const movie = dawRecord(content.Video), rawId = sourceId(movie.source), mediaId = `video:${rawId}`;
				if (!sources.has(mediaId)) sources.set(mediaId, {
					id: mediaId, name: `Missing SoundCraft movie ${rawId}`, path: '', kind: 'video', missingSourceRecord: true,
				});
				clips.push({ id: clipId, name: dawText(clip.name), mediaId, start: seconds(clip.start),
					duration: seconds(dawInteger(clip.length, 'SoundCraft clip length', 1)), sourceStart: seconds(movie.offset) });
				used.add(mediaId);
				continue;
			}
			const fade = (value: unknown): Rational => {
				if (value === undefined) return seconds(0);
				const entry = dawRecord(value), length = seconds(entry.len);
				if (length.num && (entry.shape !== 'Linear' || dawNumber(entry.curvature, 0) !== 0)) {
					issues.push(timelineImportIssue('soundcraft', 'fade-curve-converted', 'Fade length is retained with the editor default curve.', 'converted'));
				}
				return length;
			};

			if (midi && content.Midi) {
				const mediaId = `midi:${id}:${clipId}`, start = seconds(clip.start);
				if (dawNumber(clip.stretch, 1) !== 1) { omit('stretch-clip-omitted', 'A stretched MIDI clip is not imported.'); continue; }
				sources.set(mediaId, { id: mediaId, path: '', name: dawText(clip.name), kind: 'audio', midi: true });
				clips.push({ id: clipId, name: dawText(clip.name), mediaId, start, duration: seconds(dawInteger(clip.length, 'SoundCraft clip length', 1)),
					sourceStart: seconds(0), gain: dbGain(dawNumber(clip.gain_db, 0)), muted: dawBoolean(clip.muted),
					envelope: soundcraftClipEnvelope(clip, issues), fadeIn: fade(clip.fade_in), fadeOut: fade(clip.fade_out),
					midi: readSoundcraftMidi(dawRecord(content.Midi).sequence, root.tempo, start, sampleRate) });
				used.add(mediaId); continue;
			}
			if (!content.Audio || midi) { omit('clip-omitted', 'A clip outside its track import profile was omitted.'); continue; }
			if (dawNumber(clip.stretch, 1) !== 1) { omit('stretch-clip-omitted', 'A stretched clip cannot be represented by an unprocessed audio cut.'); continue; }
			const audio = dawRecord(content.Audio), mediaId = sourceId(audio.source);
			if (!sources.has(mediaId)) sources.set(mediaId, {
				id: mediaId, name: `Missing SoundCraft source ${mediaId}`, path: '', kind: 'audio', missingSourceRecord: true,
			});
			const duration = seconds(dawInteger(clip.length, 'SoundCraft clip length', 1));

			clips.push({ id: clipId, name: dawText(clip.name), mediaId, start: seconds(clip.start), duration,
				sourceStart: seconds(audio.offset), gain: dbGain(dawNumber(clip.gain_db, 0)), muted: dawBoolean(clip.muted),
				envelope: soundcraftClipEnvelope(clip, issues), fadeIn: fade(clip.fade_in), fadeOut: fade(clip.fade_out) });
			used.add(mediaId);
		}
		const folder = track.folder == null ? {} : { folderId: `folder:${String(track.folder)}` };
		if (video) {
			tracks.push({ id, name: dawText(track.name), kind: 'video', clips, ...folder,
				hidden: dawBoolean(track.hidden) || dawBoolean(track.inactive) });
			continue;
		}
		const mixer = dawRecord(track.mixer), pans = dawArray(mixer.pan);
		let pan = 0;
		if (pans.length === 1) pan = dawNumber(pans[0], 0);
		else if (!(pans.length === 2 && pans[0] === -1 && pans[1] === 1)) omit('pan-omitted', 'Independent channel panners are replaced by centered stereo balance.');
		if (dawBoolean(mixer.phase_invert)) omit('polarity-omitted', 'Track polarity inversion is not imported.');
		if (pan < -1 || pan > 1) throw new RangeError('SoundCraft pan is outside -1..1.');
		tracks.push({ id, name: dawText(track.name), kind: 'audio', clips, ...soundcraftMixStrip(track, issues), ...folder, ...(midi ? { midi: true as const } : {}),
			gain: dbGain(dawNumber(mixer.volume_db, 0) + dawNumber(mixer.trim_db, 0)), pan,
			mute: dawBoolean(mixer.mute) || dawBoolean(track.inactive), solo: dawBoolean(mixer.solo) });
	}
	const groups = root.groups;
	if (groups && (!Array.isArray(groups) || groups.length)) omit('groups-omitted', 'SoundCraft groups authoring is not imported.');
	if (movies.some(movie => !used.has(movie.id))) omit('videos-omitted', 'SoundCraft movies without an imported cut were left in the original session.');
	const { rate, dropFrame } = soundcraftRate(root.frame_rate);
	const originSamples = dawInteger(root.timecode_start ?? 0, 'SoundCraft timecode origin', Number.MIN_SAFE_INTEGER);
	const origin = multiplyRationals(divideRationals(originSamples, sampleRate), rate);
	const startFrameCount = roundRational(origin.num, origin.den, 'point');
	return { format: 'soundcraft', title: dawText(root.name), sampleRate, rate, dropFrame, startFrameCount, tracks, ...soundcraftAuxiliaryStrips(root, issues), ...soundcraftMetadata(root, issues),
		media: [...sources.values()].filter(source => used.has(source.id)), issues };
}

function soundcraftMovies(value: unknown, issues: TimelineInterchangeDocument['issues'][number][]): readonly TimelineInterchangeMedia[] {
	const omit = (message: string, data: Readonly<Record<string, unknown>>) => {
		issues.push(timelineImportIssue('soundcraft', 'videos-omitted', message, 'omitted', data));
	};
	if (value === undefined) return [];
	if (!Array.isArray(value)) {
		omit('The SoundCraft movie table is unreadable. Picture cuts retain their timing offline.', { reason: 'invalid-table' });
		return [];
	}
	const movies = new Map<string, TimelineInterchangeMedia>(), seen = new Set<string>();
	for (const [movieIndex, entry] of value.entries()) {
		let movieId: string | undefined;
		try {
			const movie = dawRecord(entry);
			movieId = sourceId(movie.id);
			const id = `video:${movieId}`;
			if (seen.has(id)) {
				movies.delete(id);
				omit('A SoundCraft movie ID names multiple records. Its picture cuts retain their timing offline.',
					{ movieId, movieIndex, reason: 'duplicate-id' });
				continue;
			}
			seen.add(id);
			const path = dawText(movie.path), name = timelineInterchangeMediaName(path, dawText(movie.name));
			const width = dawInteger(movie.width ?? 0, 'SoundCraft movie width');
			const height = dawInteger(movie.height ?? 0, 'SoundCraft movie height');
			const rate = rationalFromDouble(dawNumber(movie.frame_rate, 0));
			const duration = rationalFromDouble(dawNumber(movie.duration, 0));
			movies.set(id, { id, kind: 'video', path, name, ...(path || name ? {} : { noAuthoredLocator: true }),
				...(width && height ? { width, height } : {}), ...(rate.num > 0 ? { rate } : {}),
				...(duration.num > 0 ? { duration } : {}) });
		} catch (error) {
			if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
			omit('A SoundCraft movie record is unreadable. Any cuts using that record retain their timing offline.',
				{ ...(movieId === undefined ? {} : { movieId }), movieIndex, reason: 'invalid-record', detail: error.message });
		}
	}
	return [...movies.values()];
}

function sourceId(value: unknown): string { return String(dawInteger(value, 'SoundCraft ID')); }
function dbGain(value: number): number {
	const gain = 10 ** (value / 20);
	if (!Number.isFinite(gain)) throw new RangeError('SoundCraft gain is outside the finite range.');
	return gain;
}

function soundcraftRate(value: unknown): { rate: Rational; dropFrame: boolean } {
	const rates: Record<string, Rational> = {
		Fps24: { num: 24, den: 1 }, Fps25: { num: 25, den: 1 }, Fps30: { num: 30, den: 1 },
		Fps23_976: { num: 24000, den: 1001 }, Fps29_97: { num: 30000, den: 1001 }, Fps29_97Drop: { num: 30000, den: 1001 },
		Fps50: { num: 50, den: 1 }, Fps60: { num: 60, den: 1 }, Fps59_94: { num: 60000, den: 1001 }, Fps59_94Drop: { num: 60000, den: 1001 },
		Fps47_952: { num: 48000, den: 1001 }, Fps48: { num: 48, den: 1 }, Fps100: { num: 100, den: 1 },
		Fps119_88: { num: 120000, den: 1001 }, Fps120: { num: 120, den: 1 },
	};
	const key = dawText(value, 'Fps30'), rate = Object.hasOwn(rates, key) ? rates[key]! : null;
	if (!rate) throw new RangeError('Unsupported SoundCraft frame rate.');
	return { rate, dropFrame: key.endsWith('Drop') };
}
