/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	type DeliveryReport,
	addDeliveryReportItem,
	createDeliveryReport,
	sealDeliveryReport,
} from './delivery-report.ts';
import { DAWPROJECT_DELIVERY_FORMAT, DAWPROJECT_METADATA_ENTRY, entryBaseName, type DawprojectMetadataIssue } from './dawproject-format.ts';
import { isAudioEditorProjectSampleRate, normalizeProjectSampleRate } from './project-sample-rate.ts';
import { createDawprojectAudioClip } from './dawproject-import-audio-clip.ts';
import type { SourceProvenanceV1 } from './source-provenance.ts';
import type { DawprojectDocument } from './dawproject-import.ts';
import { buildDawprojectTempo, buildSignatureMap } from './dawproject-import-maps.ts';
import { dawprojectMarkerExtensions } from './dawproject-marker-metadata.ts';
import { appendDawprojectMidi, type DawprojectMidiSource } from './dawproject-import-midi-project.ts';
import { appendDawprojectDevices } from './dawproject-import-devices.ts';
import { dawprojectImportedFinishing } from './dawproject-import-finishing.ts';
import { applyAutomation } from './dawproject-import-automation.ts';
import {
	type Build,
	type DataRecord,
	type DawprojectImportRoutingContext,
	resolveRouting,
	reportTrackChannelWidths,
	stripRecord,
	trackForEvent,
	walkTrack,
} from './dawproject-import-structure.ts';
import {
	flattenDawprojectArrangement,
	type DawprojectAudioEvent,
	type DawprojectMarkerEvent,
	type DawprojectFlattenedOmissions,
} from './dawproject-import-timeline.ts';

/**
 * The reading half of DAWproject, part three: a parsed document plus the
 * decoded media it references, assembled into the options of a current
 * project document.
 *
 * The report has the export report's shape and dispositions with the
 * direction reversed, so the same dialog shows what an import could not carry
 * as shows what an export left behind. Anything the format states that the
 * project cannot execute — unsupported device state, clip launching, looping,
 * or unsupported automation targets — is preserved inertly where possible
 * and itemized rather than dropped silently.
 */

export type DawprojectImportReport = Omit<DeliveryReport, 'direction'> & Readonly<{ direction: 'import' }>;

export interface DawprojectDecodedMediaInfo {
	readonly frameCount: number;
	readonly channelCount: number;
	readonly sampleRate: number;
}

export interface DawprojectImportOptions {
	readonly fileName?: string;
	readonly createStableId: (prefix: string) => string;
	/**
	 * Decoded geometry per normalized entry path. An absent entry is media the
	 * archive does not hold unless recorded in damagedMedia. A null entry is
	 * present media for which no decoder produced usable PCM.
	 */
	readonly media: ReadonlyMap<string, DawprojectDecodedMediaInfo | null>;
	/** IDs already committed while each archive entry was decoded. */
	readonly stagedSourceIds?: ReadonlyMap<string, string>;
	readonly sourceProvenance?: ReadonlyMap<string, SourceProvenanceV1>;
	readonly sampleRate?: number;
	readonly deviceStates?: ReadonlyMap<string, string>;
	readonly damagedDeviceStates?: ReadonlySet<string>;
	readonly damagedMedia?: ReadonlySet<string>;
	readonly metadataIssue?: DawprojectMetadataIssue;
}

export interface DawprojectImportMediaBinding {
	readonly path: string;
	readonly sourceId: string;
}

export interface DawprojectImportPlan {
	readonly title: string;
	readonly sampleRate: number;
	/** Options for `createCurrentAudioEditorProject`. */
	readonly project: Record<string, unknown>;
	readonly media: readonly DawprojectImportMediaBinding[];
	readonly midiSources: readonly DawprojectMidiSource[];
	readonly report: DawprojectImportReport;
	readonly routingContext: DawprojectImportRoutingContext;
}

const DEFAULT_SAMPLE_RATE = 48_000;

export function buildDawprojectProject(document: DawprojectDocument, options: DawprojectImportOptions): DawprojectImportPlan {
	if (typeof options?.createStableId !== 'function') throw new TypeError('A DAWproject import requires an id factory.');
	const sampleRate = chooseSampleRate(options);
	const draft = createDeliveryReport({
		format: DAWPROJECT_DELIVERY_FORMAT, container: 'DAWproject', codec: null, sampleRate, channelCount: null, lossless: null,
	});
	const build: Build = {
		draft, sampleRate, automationLanes: [], createStableId: options.createStableId,
		tracks: [], trackByDawId: new Map(), folderByDawId: new Map(), trackNodes: [], folders: [], groups: [], sends: [],
		stripByChannelId: new Map(), busByChannelId: new Map(), nodeRoutes: [], parameters: new Map(), routes: new Map(), sendTaps: [], parentFolderIds: new Map(),
		masterChannels: 2,
		master: { id: 'master', name: 'Master', gain: 1, pan: 0, mute: false, solo: false, envelope: [] },
		omittedTracks: 0, omittedNodes: 0, devices: 0,
	};
	const { map: tempoMap, resolver, beatAtSecond } = buildDawprojectTempo(document, draft, sampleRate);
	const signatureMap = buildSignatureMap(document, draft, beatAtSecond);
	for (const track of document.tracks) walkTrack(track, null, build, document);
	resolveRouting(document, build);
	const flattened = flattenDawprojectArrangement(document, resolver);

	const { sources, clips, media, trackWidths, disabledClips } = buildDawprojectAudio(flattened.audio, options, build, document);
	const midiSources = appendDawprojectMidi(flattened.midi, build, document, sources, clips, trackWidths);
	reportTrackChannelWidths(document.tracks, build, trackWidths);
	appendDawprojectDevices(document, build, options.deviceStates, options.damagedDeviceStates);
	applyAutomation(flattened.automation, build);
	const annotations = createMarkers(flattened.markers, build);
	reportOmissions(document, flattened.omitted, disabledClips, build);
	if (options.metadataIssue) addDeliveryReportItem(draft, {
		code: options.metadataIssue === 'integrity' ? 'dawproject.metadata-damaged' : 'dawproject.metadata-unavailable',
		disposition: 'missing', severity: 'warning', data: { path: DAWPROJECT_METADATA_ENTRY, reason: options.metadataIssue },
		message: 'The archive metadata could not be read. The project uses the file name as its title.',
	});
	const title = document.metadata.title ?? stripExtension(options.fileName ?? '') ?? 'DAWproject';
	addDeliveryReportItem(draft, {
		code: 'dawproject.project-imported',
		disposition: 'preserved',
		severity: 'info',
		data: {
			application: document.application?.name ?? null,
			tracks: build.tracks.length, folders: build.folders.length, clips: clips.length,
			sources: sources.length, markers: annotations.length, sampleRate,
		},
		message: 'Tracks, channels, routing, clips, fades, tempo, and markers are read from DAWproject 1.0 vocabulary; embedded audio becomes float32 sources at its own rate.',
	});
	const finishing = dawprojectImportedFinishing(build, trackWidths);
	const project: DataRecord = {
		id: build.createStableId('project'),
		title,
		sampleRate,
		masterChannels: build.masterChannels,
		metadata: {
			title,
			artist: document.metadata.artist ?? '',
			album: document.metadata.album ?? '',
			year: document.metadata.year ?? '',
			comments: document.metadata.comment ?? '',
			tags: Object.fromEntries((['originalArtist', 'composer', 'songwriter', 'producer', 'arranger', 'genre', 'copyright', 'website'] as const)
				.flatMap(key => document.metadata[key] === undefined ? [] : [[key, document.metadata[key]]])),
		},
		sources,
		clips,
		tracks: build.tracks.map((track) => ({
			type: 'audio', id: track.id, name: track.name, gain: track.gain, pan: track.pan,
			...(track.color ? { color: track.color } : {}),
			mute: track.mute, solo: track.solo, effects: track.effects ?? [], clipIds: track.clipIds, envelope: track.envelope,
			...(track.opaqueExtensions ? { opaqueExtensions: track.opaqueExtensions } : {}),
		})),
		trackFolders: build.folders,
		sequences: [{ id: 'main-sequence', trackNodes: build.trackNodes }],
		mixer: {
			groups: build.groups.map(stripRecord),
			sends: build.sends.map(stripRecord),
			routes: Object.fromEntries([...build.routes].map(([trackId, route]) => [trackId, route])),
		},
		master: { gain: build.master.gain, pan: build.master.pan, mute: build.master.mute, envelope: build.master.envelope, effects: build.master.effects ?? [] },
		timelineAnnotations: annotations,
		tempoMap,
		signatureMap,
		automationLanes: build.automationLanes,
		finishing,
	};
	const sealed = sealDeliveryReport(draft);
	return Object.freeze({
		title,
		sampleRate,
		project,
		routingContext: Object.freeze({
			mixerGraph: finishing.mixer,
			automationLanes: Object.freeze(build.automationLanes),
			sendTaps: Object.freeze(build.sendTaps.map(tap => Object.freeze(tap))),
			nodeRoutes: Object.freeze(build.nodeRoutes.map(route => Object.freeze({ ...route,
				sends: Object.freeze(route.sends.map(send => Object.freeze(send))),
			}))),
			stripChannelCounts: Object.freeze([...build.groups, ...build.sends].map(strip => Object.freeze({
				id: strip.id, channelCount: strip.channelCount ?? 2,
			}))),
		}),
		media: Object.freeze(media),
		midiSources,
		report: Object.freeze({ ...sealed, direction: 'import' as const }),
	});
}

function chooseSampleRate(options: DawprojectImportOptions): number {
	if (options.sampleRate !== undefined) {
		return normalizeProjectSampleRate(options.sampleRate);
	}
	const counts = new Map<number, number>();
	for (const info of options.media.values()) {
		if (info && isAudioEditorProjectSampleRate(info.sampleRate)) {
			counts.set(info.sampleRate, (counts.get(info.sampleRate) ?? 0) + 1);
		}
	}
	let chosen = DEFAULT_SAMPLE_RATE;
	let best = 0;
	for (const [rate, count] of counts) {
		if (count > best || (count === best && rate > chosen)) {
			chosen = rate;
			best = count;
		}
	}
	return chosen;
}

function buildDawprojectAudio(
	events: readonly DawprojectAudioEvent[], options: DawprojectImportOptions, build: Build, document: DawprojectDocument,
) {
	const { draft } = build;
	const sources: DataRecord[] = [];
	const clips: DataRecord[] = [];
	const media: DawprojectImportMediaBinding[] = [];
	const offline = collectOfflineAudio(events, options);
	const sourceByPath = new Map<string, DataRecord>();
	const trackWidths = new Map<string, number>();
	let disabledClips = 0;
	for (const event of events) {
		if (!event.enabled) {
			disabledClips += 1;
			continue;
		}
		const pathKey = audioPathKey(event);
		const decoded = decodedAudio(event, options);
		const unavailable = offline.get(pathKey);
		const info = decoded ?? offlineGeometry(unavailable, build.sampleRate);
		if (!info) continue;
		let source = sourceByPath.get(pathKey);
		const newSource = !source;
		if (!source) {
			source = createSource(event, info, build, decoded ? options.stagedSourceIds?.get(event.path) : undefined);
			if (decoded) {
				const provenance = options.sourceProvenance?.get(event.path);
				if (provenance) source.provenance = provenance;
			} else {
				source.opaqueExtensions = { 'soundscaper.interchange': {
					format: DAWPROJECT_DELIVERY_FORMAT, path: event.path, external: event.external, offline: true,
				} };
			}
		}
		const clip = createDawprojectAudioClip(event, info, source, build);
		if (!clip) continue;
		if (newSource) {
			sourceByPath.set(pathKey, source);
			sources.push(source);
			if (decoded) {
				media.push({ path: event.path, sourceId: String(source.id) });
				reportImportedSource(event, info, String(source.id), build);
			}
		}
		const track = trackForEvent(event, build, document);
		track.clipIds.push(String(clip.id));
		clips.push(clip);
		// The regular native width is the maximum physical source width, as in audioTrackChannelCount.
		trackWidths.set(track.id, Math.max(trackWidths.get(track.id) ?? 0, info.channelCount));
	}
	for (const [pathKey, { path, external }] of offline) {
		const damaged = !external && options.damagedMedia?.has(path);
		const undecodable = !external && options.media.has(path);
		const reason = external ? 'The project references audio outside the archive.'
			: damaged ? 'The archive audio failed its integrity check.'
				: undecodable ? 'The archive audio could not be decoded.' : 'The referenced audio is unavailable in the archive.';
		addDeliveryReportItem(draft, {
			code: damaged ? 'dawproject.media-damaged' : undecodable ? 'dawproject.media-undecodable' : 'dawproject.media-missing',
			disposition: 'missing', severity: 'warning', scope: { kind: 'media', id: path }, data: { path, external },
			message: sourceByPath.has(pathKey) ? `${reason} The timeline retains an offline source.` : reason,
		});
	}
	return { sources, clips, media, trackWidths, disabledClips };
}

interface OfflineAudio {
	readonly path: string;
	readonly external: boolean;
	authoredSeconds: number | null;
	referencedSeconds: number;
	sampleRate: number | null;
	channelCount: number | null;
}

function audioPathKey({ path, external }: DawprojectAudioEvent): string {
	return `${external ? 'external' : 'archive'}:${path}`;
}

function decodedAudio(event: DawprojectAudioEvent, options: DawprojectImportOptions) {
	return event.external ? null : options.media.get(event.path);
}

function collectOfflineAudio(events: readonly DawprojectAudioEvent[], options: DawprojectImportOptions): Map<string, OfflineAudio> {
	const offline = new Map<string, OfflineAudio>();
	for (const event of events) {
		if (!event.enabled || decodedAudio(event, options)) continue;
		const key = audioPathKey(event);
		let info = offline.get(key);
		if (!info) {
			info = { path: event.path, external: event.external, authoredSeconds: null, referencedSeconds: 0, sampleRate: null, channelCount: null };
			offline.set(key, info);
		}
		const { fileSampleRate, fileChannels, fileDurationSeconds } = event;
		if (isAudioEditorProjectSampleRate(fileSampleRate)) info.sampleRate ??= fileSampleRate;
		if (fileChannels !== null && fileChannels >= 1 && fileChannels <= 64) info.channelCount ??= fileChannels;
		if (fileDurationSeconds !== null && fileDurationSeconds > 0) {
			info.authoredSeconds = Math.max(info.authoredSeconds ?? 0, fileDurationSeconds);
		}
		const end = event.loop ? event.loop.sourceStartSeconds + event.loop.sourceDurationSeconds
			: event.sourceOffsetSeconds + event.contentSpanSeconds;
		if (Number.isFinite(end) && event.contentSpanSeconds > 0) info.referencedSeconds = Math.max(info.referencedSeconds, end);
	}
	return offline;
}

function offlineGeometry(info: OfflineAudio | undefined, projectRate: number): DawprojectDecodedMediaInfo | null {
	if (!info) return null;
	const sampleRate = info.sampleRate ?? projectRate;
	const authoredFrames = Math.round((info.authoredSeconds ?? 0) * sampleRate);
	// An extent inferred from cuts must include the last cut after rounding both endpoints.
	const referencedFrames = Math.ceil(info.referencedSeconds * sampleRate) + 1;
	const frameCount = authoredFrames > 0 && Number.isSafeInteger(authoredFrames) ? authoredFrames : referencedFrames;
	if (!Number.isSafeInteger(frameCount)) return null;
	return { sampleRate, channelCount: info.channelCount ?? 2, frameCount };
}

function createSource(event: DawprojectAudioEvent, info: DawprojectDecodedMediaInfo, build: Build, stagedId?: string): DataRecord {
	const id = stagedId ?? build.createStableId('source');
	const originalName = entryBaseName(event.path) || id;
	const name = event.mediaName?.trim() ? event.mediaName : originalName;
	return {
		id, name, mimeType: dawprojectImportedAudioMimeType(originalName), storageKey: id,
		frameCount: info.frameCount, channelCount: info.channelCount,
		sampleRate: info.sampleRate, originalSampleRate: info.sampleRate,
		sampleFormat: 'float32',
	};
}

function reportImportedSource(event: DawprojectAudioEvent, info: DawprojectDecodedMediaInfo, id: string, build: Build): void {
	addDeliveryReportItem(build.draft, {
		code: 'dawproject.audio-imported',
		disposition: 'preserved',
		severity: 'info',
		scope: { kind: 'source', id },
		data: { path: event.path, frames: info.frameCount, channels: info.channelCount, sampleRate: info.sampleRate },
		message: 'The embedded audio file is decoded once and stored as a float32 source at its own sample rate.',
	});
}

function createMarkers(markers: readonly DawprojectMarkerEvent[], build: Build): DataRecord[] {
	let clamped = 0;
	let colored = 0;
	const annotations = markers.map((marker) => {
		if (marker.frame < 0) clamped += 1;
		if (marker.color) colored += 1;
		return {
			id: build.createStableId('marker'),
			sequenceId: 'main-sequence',
			kind: 'marker',
			anchor: 'sample',
			positionFrame: Math.max(0, marker.frame),
			name: marker.name,
			color: 'auto',
			batchId: null,
			opaqueExtensions: dawprojectMarkerExtensions(marker.comment),
		};
	});
	if (clamped > 0) {
		addDeliveryReportItem(build.draft, {
			code: 'dawproject.markers-clamped', disposition: 'converted', severity: 'warning',
			data: { markers: clamped }, message: 'Markers before the arrangement origin are placed at the origin.',
		});
	}
	if (colored > 0) {
		addDeliveryReportItem(build.draft, {
			code: 'dawproject.marker-colors-omitted', disposition: 'omitted', severity: 'info',
			data: { markers: colored }, message: 'Marker colours are a fixed palette here; imported markers take the automatic colour.',
		});
	}
	if (annotations.length > 0) {
		addDeliveryReportItem(build.draft, {
			code: 'dawproject.markers-preserved', disposition: 'preserved', severity: 'info',
			data: { markers: annotations.length }, message: 'Arrangement markers become timeline markers at their sample positions.',
		});
	}
	return annotations;
}

function reportOmissions(
	document: DawprojectDocument,
	omitted: DawprojectFlattenedOmissions,
	disabledClips: number,
	build: Build,
): void {
	const { draft } = build;
	if (omitted.loopedClips > 0) addDeliveryReportItem(draft, {
		code: 'dawproject.clip-loops-converted', disposition: 'converted', severity: 'warning',
		data: { clips: omitted.loopedClips },
		message: 'Some loop periods could not be reproduced as a native loop; only the first pass up to the authored loop end is retained.',
	});
	const items: [string, number, string][] = [
		['dawproject.notes-omitted', omitted.notes, 'Note events have no instrument to play here and are not imported.'],
		['dawproject.video-omitted', omitted.video, 'Video clips are not imported by the audio project importer.'],
		['dawproject.clip-automation-omitted', omitted.clipAutomation, 'Automation inside clips has no clip-local envelope to become.'],
		['dawproject.clip-references-unresolved', omitted.unresolvedReferences, 'Alias clips whose referenced timeline is missing or circular are not imported.'],
		['dawproject.content-unsupported', omitted.unsupportedContent, 'Timeline content outside the audio, warp, clip, and marker vocabulary is not imported.'],
		['dawproject.disabled-clips-omitted', disabledClips, 'Disabled clips are not played and are not imported.'],
		['dawproject.mixer-nodes-omitted', build.omittedNodes, 'VCA channels have no equivalent here and are not imported.'],
		['dawproject.scenes-omitted', document.scenes, 'Clip launcher scenes have no arrangement position and are not imported.'],
	];
	for (const [code, count, message] of items) {
		if (count <= 0) continue;
		addDeliveryReportItem(draft, { code, disposition: 'omitted', severity: 'warning', data: { count }, message });
	}
}

export function dawprojectImportedAudioMimeType(name: string): string {
	const extension = /\.([a-z0-9]+)$/iu.exec(name)?.[1]?.toLowerCase() ?? '';
	switch (extension) {
		case 'aif': case 'aiff': return 'audio/aiff';
		case 'flac': return 'audio/flac';
		case 'mp3': return 'audio/mpeg';
		case 'ogg': case 'oga': return 'audio/ogg';
		case 'opus': return 'audio/opus';
		case 'm4a': case 'mp4': return 'audio/mp4';
		case 'mov': return 'video/quicktime';
		default: return 'audio/wav';
	}
}

function stripExtension(fileName: string): string | null {
	const base = entryBaseName(fileName).replace(/\.dawproject$/iu, '').trim();
	return base || null;
}
