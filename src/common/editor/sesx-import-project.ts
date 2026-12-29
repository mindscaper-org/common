/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	type DeliveryReport,
	addDeliveryReportItem,
	createDeliveryReport,
	sealDeliveryReport,
} from './delivery-report.ts';
import { dawprojectImportedAudioMimeType } from './dawproject-import-project.ts';
import type { SesxClip, SesxDocument, SesxTrack } from './sesx-import.ts';
import { isSesxIdentityChannelSelection, resolveSesxChannelMap, sesxChannelSelectionKey, type SesxChannelSelection } from './sesx-channel-map.ts';
import type { SourceProvenanceV1 } from './source-provenance.ts';
import { convertSesxOverlapOrder, type SesxImportedClip, type SesxOverlapEntry } from './sesx-overlap-conversion.ts';
import { clamp as clampNumber } from '../foundation/number-clamp.ts';

export type SesxImportReport = Omit<DeliveryReport, 'direction'> & Readonly<{ direction: 'import' }>;

export interface SesxDecodedMediaInfo {
	readonly frameCount: number;
	readonly channelCount: number;
	readonly sampleRate: number;
}

export interface SesxImportOptions {
	readonly fileName?: string;
	/** Geometry is keyed by Audition file ID; null means present but undecodable. */
	readonly media: ReadonlyMap<string, SesxDecodedMediaInfo | null>;
	readonly resolutionIssues?: ReadonlyMap<string, 'ambiguous' | 'scan-limited'>;
	readonly stagedSourceIds?: ReadonlyMap<string, string>;
	readonly stagedChannelSources?: ReadonlyMap<string, ReadonlyMap<string, string>>;
	readonly sourceProvenance?: ReadonlyMap<string, SourceProvenanceV1>;
	readonly createStableId: (prefix: string) => string;
}

export interface SesxImportMediaBinding {
	readonly fileId: string;
	readonly sourceId: string;
}

export interface SesxImportPlan {
	readonly title: string;
	readonly sampleRate: number;
	/** Options for createCurrentAudioEditorProject. */
	readonly project: Record<string, unknown>;
	readonly media: readonly SesxImportMediaBinding[];
	readonly report: SesxImportReport;
}

type DataRecord = Record<string, unknown>;
type Draft = ReturnType<typeof createDeliveryReport>;

export function buildSesxProject(document: SesxDocument, options: SesxImportOptions, format: 'sesx' | 'ses' = 'sesx'): SesxImportPlan {
	if (typeof options?.createStableId !== 'function') throw new TypeError('An SESX import requires an id factory.');
	if (!options.media || typeof options.media.get !== 'function') throw new TypeError('An SESX import requires decoded media geometry.');
	const { sampleRate } = document;
	const title = options.fileName?.split(/[\\/]/u).at(-1)?.replace(/\.sesx$/iu, '').trim() || 'Audition session';
	const draft = createDeliveryReport({
		format: 'sesx', container: 'Adobe Audition SESX', codec: null,
		sampleRate, channelCount: document.channelCount, lossless: null,
	});
	const sources: DataRecord[] = [];
	const clips: DataRecord[] = [];
	const tracks: DataRecord[] = [];
	const trackNodes: DataRecord[] = [];
	const media: SesxImportMediaBinding[] = [];
	const sourceByLayout = new Map<string, DataRecord>();
	const offlineByLayout = new Map<string, DataRecord>();
	const rejectedFileIds = new Set<string>();
	const hasSolo = document.tracks.some(track => track.solo);
	for (const track of document.tracks) {
		const trackId = options.createStableId('track');
		const safeSolo = hasSolo && !track.mute && track.soloSafe === true;
		if (safeSolo) addDeliveryReportItem(draft, { code: 'sesx.solo-safe-converted', disposition: 'converted', severity: 'info',
			scope: { kind: 'track', id: trackId }, message: 'An Audition solo-safe track is imported as soloed to preserve the saved solo mix.' });
		const builtTrack: DataRecord = {
			type: 'audio', id: trackId, name: track.name,
			gain: boundedGain(track.gain, 4, draft, { kind: 'track', id: trackId }),
			pan: track.pan, mute: track.mute, solo: track.solo || safeSolo, clipIds: [], envelope: [],
		};
		tracks.push(builtTrack);
		trackNodes.push({ kind: 'track', id: trackId, parentFolderId: null });
		const overlapEntries: SesxOverlapEntry[] = [];
		for (const clip of track.clips) {
			const { info, channelMapOmitted, sourceId, layoutKey, projectedChannels } = clipMedia(document, options, clip, rejectedFileIds, draft);
			const offline = !info || clip.sourceInFrame >= info.frameCount;
			const tailStart = info && !offline && info.frameCount < clip.sourceOutFrame && !clip.looped && !clip.stretch
				&& clip.endFrame - clip.startFrame === clip.sourceOutFrame - clip.sourceInFrame
				? clip.startFrame + (info.frameCount - clip.sourceInFrame) : null;
			const imported = buildClip(clip, track, info, tailStart !== null, channelMapOmitted, draft, options.createStableId);
			if (clip.offline) {
				addDeliveryReportItem(draft, {
					code: 'sesx.offline-clip-retained', disposition: 'preserved', severity: 'info',
					scope: { kind: 'clip', id: imported.id, track: track.name },
					message: 'The Audition clip was saved offline. Its position and source range are retained.',
				});
			}
			if (offline) {
				imported.sourceId = offlineSourceId(clip, track, info);
				overlapEntries.push({ clip: imported, authored: clip, position: overlapEntries.length, offline });
				continue;
			}
			let source = sourceByLayout.get(layoutKey);
			if (!source) {
				const id = sourceId ?? options.createStableId('source');
				const name = document.files.get(clip.fileId)?.name || clip.name || id;
				source = {
					id, name, mimeType: dawprojectImportedAudioMimeType(name), storageKey: id,
					...(!!options.sourceProvenance?.has(clip.fileId) && { provenance: options.sourceProvenance.get(clip.fileId) }),
					frameCount: info.frameCount, channelCount: info.channelCount,
					sampleRate: info.sampleRate, originalSampleRate: info.sampleRate,
					sampleFormat: 'float32',
					...(!!projectedChannels && {
						opaqueExtensions: { 'soundscaper.interchange': { format, mediaId: clip.fileId,
							channelIndices: projectedChannels } },
					}),
				};
				sources.push(source);
				sourceByLayout.set(layoutKey, source);
				media.push({ fileId: clip.fileId, sourceId: id });
			}
			imported.sourceId = String(source.id);
			const offlineTail = tailStart === null ? undefined : { sourceId: offlineSourceId(clip, track, info), startFrame: tailStart };
			if (offlineTail) addDeliveryReportItem(draft, {
				code: 'sesx.clip-tail-retained-offline', disposition: 'missing', severity: 'warning',
				scope: { kind: 'clip', id: imported.id },
				data: { availableFrames: offlineTail.startFrame - clip.startFrame, offlineFrames: clip.endFrame - offlineTail.startFrame },
				message: 'The available audio is kept. The rest of the clip is retained offline at its original position.',
			});
			overlapEntries.push({ clip: imported, authored: clip, position: overlapEntries.length, ...(offlineTail && { offlineTail }) });
		}
		const converted = convertSesxOverlapOrder(overlapEntries, options.createStableId);
		clips.push(...converted.clips);
		builtTrack.clipIds = converted.clips.map(({ id }) => id);
		if (converted.convertedClipIds.length) addDeliveryReportItem(draft, {
			code: 'sesx.overlap-order-converted', disposition: 'converted', severity: 'info',
			scope: { kind: 'track', id: trackId }, data: { clipIds: converted.convertedClipIds },
			message: 'Audition overlap order is preserved by importing only each clip’s audible source spans.',
		});
	}
	const referencedSources = new Set(clips.map((clip) => clip.sourceId));
	const retainedSources = sources.filter((source) => referencedSources.has(String(source.id)));
	const retainedMedia = media.filter(({ sourceId }) => referencedSources.has(sourceId));
	reportOmissions(document, draft);
	addDeliveryReportItem(draft, {
		code: 'sesx.project-imported', disposition: 'preserved', severity: 'info',
		data: { tracks: tracks.length, clips: clips.length, sources: retainedSources.length, sampleRate, applicationVersion: document.applicationVersion },
		message: 'Audition audio tracks and clips were imported into a local project.',
	});
	const project: DataRecord = {
		id: options.createStableId('project'), title, sampleRate, masterChannels: document.channelCount,
		metadata: { title },
		sources: retainedSources, clips, tracks,
		sequences: [{ id: 'main-sequence', trackNodes }],
		master: {
			gain: boundedGain(document.master.gain, 4, draft, { kind: 'master' }),
			pan: document.master.pan, mute: document.master.mute, envelope: [],
		},
	};
	const sealed = sealDeliveryReport(draft);
	return Object.freeze({
		title, sampleRate, project,
		media: Object.freeze(retainedMedia),
		report: Object.freeze({ ...sealed, direction: 'import' as const }),
	});

	function offlineSourceId(clip: SesxClip, track: SesxTrack, info: SesxDecodedMediaInfo | null): string {
		const channels = clip.channelMap && clip.channelMap !== 'invalid' ? clip.channelMap : null;
		const layoutKey = JSON.stringify([clip.fileId, clip.channelMap]);
		const existing = offlineByLayout.get(layoutKey);
		if (existing) {
			existing.frameCount = Math.max(Number(existing.frameCount), clip.sourceOutFrame);
			if (info) existing.channelCount = info.channelCount;
			return String(existing.id);
		}
		const reference = document.files.get(clip.fileId);
		const id = options.createStableId('source');
		const path = reference?.relativePath ?? reference?.absolutePath ?? null;
		const name = (path ? reference?.name : clip.name) || id;
		const channelMapStatus = format === 'sesx' && !channels ? (clip.channelMap === 'invalid' ? 'invalid' : 'implicit') : null;
		const placeholder = {
			id, name, mimeType: dawprojectImportedAudioMimeType(name), storageKey: id,
			frameCount: clip.sourceOutFrame, channelCount: info?.channelCount ?? channels?.length ?? track.channelCount,
			sampleRate, originalSampleRate: sampleRate, sampleFormat: 'float32',
			opaqueExtensions: { 'soundscaper.interchange': { format, mediaId: clip.fileId, path, offline: true,
				...(!!channels && { channelIndices: channels }),
				...(!!channelMapStatus && { channelMapStatus }),
				...(!reference && { missingSourceRecord: true }), ...(!path && { noAuthoredLocator: true }) } },
		};
		offlineByLayout.set(layoutKey, placeholder);
		sources.push(placeholder);
		return id;
	}
}

interface SesxClipMedia {
	readonly info: SesxDecodedMediaInfo | null;
	readonly channelMapOmitted: boolean;
	readonly sourceId?: string;
	readonly layoutKey: string;
	readonly projectedChannels?: SesxChannelSelection;
}

function clipMedia(
	document: SesxDocument, options: SesxImportOptions, clip: SesxClip, rejected: Set<string>, draft: Draft,
): SesxClipMedia {
	const unavailable = (channelMapOmitted: boolean): SesxClipMedia => ({ info: null, channelMapOmitted, layoutKey: '' });
	if (clip.channelMap === 'invalid') return unavailable(true);
	if (clip.offline) return unavailable(false);
	const decoded = usableMedia(document, options, clip, rejected, draft);
	if (!decoded) return unavailable(false);
	const selection = resolveSesxChannelMap(clip.channelMap, decoded.channelCount);
	if (!selection) {
		if (!clip.channelMap) reportUnsupportedMedia(clip.fileId, decoded, document.sampleRate, rejected, draft);
		return unavailable(Boolean(clip.channelMap));
	}
	const key = sesxChannelSelectionKey(selection);
	const identity = isSesxIdentityChannelSelection(selection, decoded.channelCount);
	const sourceId = options.stagedChannelSources
		? options.stagedChannelSources.get(clip.fileId)?.get(key) : identity ? options.stagedSourceIds?.get(clip.fileId) : undefined;
	if (sourceId === undefined && (options.stagedChannelSources || !identity)) return unavailable(Boolean(clip.channelMap));
	return {
		info: { ...decoded, channelCount: selection.length }, channelMapOmitted: false, sourceId,
		layoutKey: JSON.stringify([clip.fileId, key]), ...(!identity && { projectedChannels: selection }),
	};
}

function usableMedia(
	document: SesxDocument,
	options: SesxImportOptions,
	clip: SesxClip,
	rejected: Set<string>,
	draft: Draft,
): SesxDecodedMediaInfo | null {
	const info = options.media.get(clip.fileId);
	if (!info) {
		if (!rejected.has(clip.fileId)) {
			rejected.add(clip.fileId);
			const undecodable = options.media.has(clip.fileId);
			const resolutionIssue = options.resolutionIssues?.get(clip.fileId);
			addDeliveryReportItem(draft, {
				code: undecodable ? 'sesx.media-undecodable'
					: resolutionIssue === 'ambiguous' ? 'sesx.media-ambiguous'
					: resolutionIssue === 'scan-limited' ? 'sesx.media-scan-limited' : 'sesx.media-missing',
				disposition: 'missing', severity: 'error',
				scope: { kind: 'media', id: clip.fileId },
				data: { path: document.files.get(clip.fileId)?.relativePath ?? document.files.get(clip.fileId)?.absolutePath ?? null },
				message: undecodable ? 'The referenced audio could not be decoded. Its clips are retained offline.'
					: resolutionIssue === 'ambiguous' ? 'Several audio files match this reference. Its clips are retained offline.'
					: resolutionIssue === 'scan-limited' ? 'The media folder search reached its safety limit. Unresolved clips are retained offline.'
					: 'The referenced audio file was not found. Its clips are retained offline.',
			});
		}
		return null;
	}
	if (info.sampleRate !== document.sampleRate || !Number.isSafeInteger(info.frameCount) || info.frameCount <= 0
		|| !Number.isSafeInteger(info.channelCount) || info.channelCount < 1) {
		reportUnsupportedMedia(clip.fileId, info, document.sampleRate, rejected, draft);
		return null;
	}
	return info;
}

function reportUnsupportedMedia(fileId: string, info: SesxDecodedMediaInfo, sampleRate: number, rejected: Set<string>, draft: Draft): void {
	if (rejected.has(fileId)) return;
	rejected.add(fileId);
	const mismatch = info.sampleRate !== sampleRate;
	addDeliveryReportItem(draft, {
		code: mismatch ? 'sesx.sample-rate-mismatch' : 'sesx.media-unsupported',
		disposition: 'missing', severity: 'warning', scope: { kind: 'media', id: fileId },
		data: { sampleRate: info.sampleRate, sessionSampleRate: sampleRate, channels: info.channelCount },
		message: mismatch
			? 'The decoded file has a different sample rate from the SESX session. Its clips are retained offline because their source offsets cannot be verified.'
			: 'The decoded file has unsupported audio geometry. Affected clips are retained offline.',
	});
}

function buildClip(
	clip: SesxClip,
	track: SesxTrack,
	info: SesxDecodedMediaInfo | null,
	retainOfflineTail: boolean,
	channelMapOmitted: boolean,
	draft: Draft,
	createStableId: (prefix: string) => string,
): SesxImportedClip {
	const id = createStableId('clip');
	const requested = clip.endFrame - clip.startFrame;
	const sourceSpan = clip.sourceOutFrame - clip.sourceInFrame;
	const available = info ? info.frameCount - clip.sourceInFrame : 0;
	const offline = available <= 0;
	if (info && offline) {
		addDeliveryReportItem(draft, {
			code: 'sesx.clip-out-of-range', disposition: 'missing', severity: 'warning',
			scope: { kind: 'clip', id }, data: { sourceInFrame: clip.sourceInFrame, frameCount: info.frameCount },
			message: 'The clip starts beyond the end of its audio file. Its position and source range are retained offline.',
		});
	}
	const duration = offline || retainOfflineTail ? requested : Math.min(requested, sourceSpan, available);
	if (!offline && (duration < requested || duration < sourceSpan)) {
		addDeliveryReportItem(draft, {
			code: 'sesx.clip-extent-converted', disposition: 'converted', severity: 'warning',
			scope: { kind: 'clip', id },
			data: { timelineFrames: requested, sourceFrames: sourceSpan, availableFrames: available, importedFrames: duration },
			message: 'The imported clip is limited to the source audio that plays once at the session sample rate.',
		});
	}
	if (clip.looped) {
		addDeliveryReportItem(draft, {
			code: 'sesx.loops-omitted', disposition: 'omitted', severity: 'warning', scope: { kind: 'clip', id },
			message: offline ? 'The offline clip keeps its authored range without its Audition loop settings.'
				: 'Audition clip looping is not imported; only one pass of the source is kept.',
		});
	}
	if (clip.linkedCrossfade) reportClipOmission(draft, 'sesx.crossfade-omitted', id,
		'Audition linked crossfades are not imported; clip fades remain independent.');
	if (clip.stretch) reportClipOmission(draft, 'sesx.stretch-omitted', id, 'Audition clip stretching is not imported.');
	if (clip.unsupportedPan) reportClipOmission(draft, 'sesx.clip-pan-omitted', id, 'Audition clip pan is not imported.');
	if (channelMapOmitted) {
		reportClipOmission(draft, 'sesx.channel-map-omitted', id, 'The Audition clip channel map could not be verified. The clip is retained offline.');
	}
	if (clip.fadeCurvesChanged) {
		addDeliveryReportItem(draft, {
			code: 'sesx.fade-curve-converted', disposition: 'converted', severity: 'warning', scope: { kind: 'clip', id },
			message: 'Audition fade length is kept, but its non-linear curve becomes the editor default curve.',
		});
	}
	return {
		id, sourceId: '', title: clip.name || track.name,
		timelineStartFrame: clip.startFrame,
		sourceStartFrame: clip.sourceInFrame,
		sourceDurationFrames: offline ? sourceSpan : duration,
		durationFrames: duration,
		fadeInFrames: Math.min(clip.fadeInFrames, duration),
		fadeOutFrames: Math.min(clip.fadeOutFrames, duration),
		gain: clip.muted ? 0 : boundedGain(clip.gain, 16, draft, { kind: 'clip', id }),
		speedRatio: offline ? clampNumber(sourceSpan / duration, 0.001, 1_000) : 1,
	};
}

function reportClipOmission(draft: Draft, code: string, id: string, message: string): void {
	addDeliveryReportItem(draft, {
		code, disposition: 'omitted', severity: 'warning', scope: { kind: 'clip', id }, message,
	});
}

function boundedGain(gain: number, maximum: number, draft: Draft, scope: Readonly<Record<string, unknown>>): number {
	if (!Number.isFinite(gain) || gain < 0) throw new RangeError('SESX gain must be finite and non-negative.');
	if (gain <= maximum) return gain;
	addDeliveryReportItem(draft, {
		code: 'sesx.gain-clamped', disposition: 'converted', severity: 'warning',
		scope, data: { authoredGain: gain, importedGain: maximum },
		message: 'Audition gain exceeds the editor range and is limited to its maximum.',
	});
	return maximum;
}

function reportOmissions(document: SesxDocument, draft: Draft): void {
	const omissionItems: readonly [keyof SesxDocument['omissions'], string, string][] = [
		['effects', 'sesx.effects-omitted', 'Audition effects and plug-ins are not imported; tracks play dry.'],
		['automation', 'sesx.automation-omitted', 'Audition automation is not imported; static controls are used.'],
		['routing', 'sesx.routing-omitted', 'Non-master Audition routing is not imported.'],
		['video', 'sesx.video-omitted', 'Audition video tracks and clips are not imported.'],
		['markers', 'sesx.markers-omitted', 'Audition markers are not imported.'],
		['clipGroups', 'sesx.clip-groups-omitted', 'Audition clip group relationships are not imported.'],
	];
	for (const [field, code, message] of omissionItems) {
		const count = document.omissions[field];
		if (count <= 0) continue;
		addDeliveryReportItem(draft, {
			code, disposition: 'omitted', severity: 'warning', data: { count }, message,
		});
	}
}
