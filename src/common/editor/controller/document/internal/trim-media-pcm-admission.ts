/* SPDX-License-Identifier: AGPL-3.0-only */

import { EXTERNAL_MEDIA_EXTENSION } from '../../../desktop-external-media.ts';
import { readSessionSnapshots } from '../../../session-snapshots.ts';
import { SOURCE_CHUNK_FRAMES } from '../../../source-pcm-contract.ts';
import { collectTrackPlaylistSourceIds } from '../../../track-playlist-media.ts';
import type { TrimMediaSourcePlan } from '../../../trim-media-plan.ts';
import { isNonArrayObject } from '../../../../foundation/non-array-object.ts';
import { isNonEmptyArray } from '../../../../foundation/array-admission.ts';

type Data = Readonly<Record<string, unknown>>;

export function projectTrimRecords(value: unknown): readonly Data[] {
	return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function isRecord(value: unknown): value is Data {
	return isNonArrayObject(value);
}

export function authoredExternalTrimSource(source: Data): boolean {
	return source.externalMedia != null || (isRecord(source.opaqueExtensions) && EXTERNAL_MEDIA_EXTENSION in source.opaqueExtensions);
}

/** Qualify only the audio reads represented by the ordinary clip-range plan. */
export function managedTrimPcmSourceIds(project: Data, plans: readonly TrimMediaSourcePlan[]): ReadonlySet<string> {
	const ids = new Set<string>();
	if (project.schemaFamily !== 'soundscaper' || hasAudioProcessing(project)) return ids;
	const references = new Map<string, Data[]>();
	for (const clip of [...projectTrimRecords(project.clips),
		...projectTrimRecords(isRecord(project.projectBin) ? project.projectBin.clips : null)]) {
		const id = String(clip.sourceId);
		const entries = references.get(id);
		if (entries) entries.push(clip);
		else references.set(id, [clip]);
	}
	const protectedIds = new Set(collectTrackPlaylistSourceIds(project));
	for (const snapshot of readSessionSnapshots(project)) {
		for (const id of snapshot.sourceIds) protectedIds.add(id);
	}
	for (const group of projectTrimRecords(project.takeGroups)) {
		for (const take of projectTrimRecords(group.takes)) protectedIds.add(String(take.sourceId));
	}
	const sources = new Map(projectTrimRecords(project.sources).map(source => [source.id, source]));
	for (const { sourceId, referenceCount, retained, wholeSourceRetained } of plans) {
		const source = sources.get(sourceId);
		const clips = references.get(sourceId);
		if (!source || wholeSourceRetained || retained.length !== 1 || protectedIds.has(sourceId)
			|| !clips || clips.length !== referenceCount) continue;
		if (source.kind === 'audio' && (source.channelCount === 1 || source.channelCount === 2)
			&& source.sampleFormat === 'float32' && typeof source.chunkFrames === 'number'
			&& Number.isSafeInteger(source.chunkFrames) && source.chunkFrames > 0 && source.chunkFrames <= SOURCE_CHUNK_FRAMES
			&& ordinaryFileProvenance(source.provenance) && !authoredExternalTrimSource(source) && emptyExtensions(source.opaqueExtensions)
			&& clips.every(ordinaryForwardClip)) ids.add(sourceId);
	}
	return ids;
}

function ordinaryForwardClip(clip: Data): boolean {
	return clip.kind === 'audio' && clip.anchor === 'sample' && clip.speedRatio === 1 && clip.pitchCents === 0
		&& !clip.reversed && !clip.stretchToTempo && clip.warpMap == null && clip.avLinkId == null
		&& !clip.trimStartFrames && !clip.trimEndFrames && !hasEntries(clip.effects) && emptyExtensions(clip.opaqueExtensions);
}

function hasAudioProcessing(project: Data): boolean {
	const tracks = projectTrimRecords(project.tracks);
	const mixer = isRecord(project.mixer) ? project.mixer : {};
	return tracks.some(track => track.audioFreeze != null || hasEntries(track.effects))
		|| (isRecord(project.master) && hasEntries(project.master.effects))
		|| ['groups', 'sends', 'cues', 'outputs'].some(kind => projectTrimRecords(mixer[kind]).some(strip => hasEntries(strip.effects)))
		|| hasEntries(project.nativePluginStates) || hasEntries(project.assistanceAssets);
}

function hasEntries(value: unknown): boolean {
	return isNonEmptyArray(value);
}

function ordinaryFileProvenance(value: unknown): boolean {
	if (value == null) return true;
	if (!isRecord(value) || value.schemaVersion !== 1 || value.classification !== 'imported') return false;
	const contributions = projectTrimRecords(value.contributions);
	const entry = contributions[0];
	if (contributions.length !== 1 || !entry || !isRecord(entry.origin)
		|| entry.origin.kind !== 'local-file' || hasEntries(entry.attachments)) return false;
	const metadata = entry.metadata;
	return isRecord(metadata) && ['normalized', 'raw', 'namespaces'].every(key => emptyExtensions(metadata[key]));
}

function emptyExtensions(value: unknown): boolean {
	return value == null || (isRecord(value) && Object.keys(value).length === 0);
}
