/* SPDX-License-Identifier: AGPL-3.0-only */

import { addAup4CompatibilityItem } from './aup4-profile.js';
import { audacityAnnotationExportOriginCrossing, audacityAnnotationExportTitle } from './audacity-annotation-interchange.ts';
import { retainedNativeAudacityLabelTracks } from './aup4-native-label-tracks.ts';
import { projectForRuntimeConsumers } from './project-current-runtime.ts';
import { isTimelineAnnotationProjectSchema } from './project-schema-version.ts';
import { timelineMarkerGroupId } from './timeline-marker-groups.ts';
import type { RuntimeClipProject } from './runtime-clip-projection.ts';
import {
	resolveRuntimeTimelineAnnotationsProjection,
	type RuntimeTimelineAnnotationProjection,
} from './runtime-timeline-annotation-projection.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';
import { isNonEmptyString } from '../foundation/scalar-admission.ts';

type DataRecord = Record<string, unknown>;

/** Restore verified Audacity tracks and put remaining annotations on a separate label track. */
export function flattenAup4TimelineAnnotations(
	projectValue: RuntimeClipProject,
	normalizedProject: DataRecord,
	compatibilityReport: DataRecord,
): void {
	const project = projectForRuntimeConsumers(projectValue) as RuntimeClipProject & DataRecord;
	if (!isTimelineAnnotationProjectSchema(project)) return;
	const projected = resolveRuntimeTimelineAnnotationsProjection(
		project as Parameters<typeof resolveRuntimeTimelineAnnotationsProjection>[0],
	);
	if (!projected.length) return;
	const primarySequenceId = canonicalId(project.primarySequenceId, 'project.primarySequenceId');
	const retained = projected.filter(({ sequenceId }) => sequenceId === primarySequenceId);
	const omittedSequenceCount = projected.length - retained.length;
	if (omittedSequenceCount) addItem(compatibilityReport, {
		code: 'TIMELINE_ANNOTATION_NON_PRIMARY_SEQUENCE_OMITTED',
		severity: 'warning',
		disposition: 'omitted',
		message: 'Audacity projects have one flat timeline; annotations outside the primary sequence were omitted.',
		scope: { kind: 'project' },
		data: { count: omittedSequenceCount },
	});
	if (!retained.length) {
		clearNormalizedAnnotations(normalizedProject);
		return;
	}
	const selectedIds = new Set(stringArray(recordOrNull(project.selection)?.annotationIds));
	const label = (annotation: RuntimeTimelineAnnotationProjection, nativeTiming = audacityAnnotationExportOriginCrossing(annotation, project.sampleRate)) => ({
		id: `aup4-annotation-${annotation.id}`,
		title: audacityAnnotationExportTitle(annotation),
		startFrame: annotation.timelineStartFrame,
		endFrame: annotation.timelineEndFrame,
		nativeTiming,
		color: 'auto',
		selected: selectedIds.has(annotation.id),
		groupId: timelineMarkerGroupId(annotation),
		opaqueExtensions: {},
	});
	const tracks = recordArray(normalizedProject.tracks, 'normalizedProject.tracks');
	const trackIds = new Set(tracks.map(({ id }) => String(id)));
	const restored = retainedNativeAudacityLabelTracks(retained, project.sampleRate, trackIds);
	const placements = new Map<string | null, DataRecord[]>();
	const restoredIds = new Set<string>();
	const selectedTrackIds = new Set(stringArray(recordOrNull(normalizedProject.selection)?.trackIds));
	for (const track of restored) {
		const id = uniqueTrackId(trackIds, `audacity-label-track-${track.index}`);
		const labels = track.members.map(({ annotation, timing }) => label(annotation, timing));
		const sameAnchor = placements.get(track.afterTrackId) ?? [];
		sameAnchor.push(labelTrack(id, track.name, labels, track.height, track.collapsed));
		placements.set(track.afterTrackId, sameAnchor);
		for (const { annotation } of track.members) restoredIds.add(annotation.id);
		if (track.selected && labels.every(candidate => candidate.selected)) selectedTrackIds.add(id);
	}
	const normalizedTracks = [...(placements.get(null) ?? []), ...tracks.flatMap(track => [track, ...(placements.get(String(track.id)) ?? [])])];
	const flattened = retained.filter(annotation => !restoredIds.has(annotation.id));
	if (flattened.length) {
		const name = 'Timeline annotations';
		normalizedTracks.push(labelTrack(uniqueTrackId(trackIds, 'soundscaper-timeline-annotations'), name, flattened.map(annotation => label(annotation))));
		addItem(compatibilityReport, {
			code: 'TIMELINE_ANNOTATIONS_FLATTENED_TO_AUDACITY_LABEL_TRACK',
			severity: 'info',
			disposition: 'converted',
			message: 'Timeline annotations were flattened in projected order to a distinct Audacity label track.',
			scope: { kind: 'project' },
			data: { count: flattened.length, trackName: name },
		});
	}
	normalizedProject.tracks = normalizedTracks;
	const normalizedSelection = recordOrNull(normalizedProject.selection);
	if (normalizedSelection) normalizedSelection.trackIds = [...selectedTrackIds];
	reportLosses(retained, flattened, compatibilityReport);
	clearNormalizedAnnotations(normalizedProject);
}

function labelTrack(id: string, name: string, labels: readonly DataRecord[], height = 96, collapsed = false) {
	return { schemaVersion: 2, type: 'label', id, name, labels, color: 'auto', collapsed, height, opaqueExtensions: {} };
}

function reportLosses(
	annotations: readonly RuntimeTimelineAnnotationProjection[],
	flattened: readonly RuntimeTimelineAnnotationProjection[],
	report: DataRecord,
): void {
	const musicalAnchorCount = annotations.filter(({ anchor }) => anchor === 'musical').length;
	const batchIdentityCount = flattened.filter(({ batchId }) => batchId !== null).length;
	const colorCount = annotations.filter(({ color }) => color !== 'auto').length;
	const opaqueCount = annotations.filter(({ opaqueExtensions }) => Object.keys(opaqueExtensions).length > 0).length;
	if (musicalAnchorCount) addItem(report, {
		code: 'TIMELINE_ANNOTATION_MUSICAL_ANCHOR_PROJECTED',
		severity: 'warning',
		disposition: 'converted',
		message: 'Audacity labels store seconds, so musical annotation authority was projected through the tempo map.',
		scope: { kind: 'project' },
		data: { count: musicalAnchorCount },
	});
	if (batchIdentityCount) addItem(report, {
		code: 'TIMELINE_ANNOTATION_BATCH_ID_OMITTED',
		severity: 'warning',
		disposition: 'omitted',
		message: 'Audacity labels cannot retain timeline annotation batch identities.',
		scope: { kind: 'project' },
		data: { count: batchIdentityCount },
	});
	if (colorCount) addItem(report, {
		code: 'TIMELINE_ANNOTATION_COLOR_OMITTED',
		severity: 'warning',
		disposition: 'omitted',
		message: 'Audacity labels cannot retain per-annotation colors.',
		scope: { kind: 'project' },
		data: { count: colorCount },
	});
	if (opaqueCount) addItem(report, {
		code: 'TIMELINE_ANNOTATION_OPAQUE_EXTENSIONS_OMITTED',
		severity: 'warning',
		disposition: 'omitted',
		message: 'Audacity labels omit additional timeline annotation data that has no native label field.',
		scope: { kind: 'project' },
		data: { count: opaqueCount },
	});
	addItem(report, {
		code: 'TIMELINE_ANNOTATION_STABLE_IDS_OMITTED',
		severity: 'warning',
		disposition: 'omitted',
		message: 'Audacity labels do not retain Soundscaper timeline annotation stable identities.',
		scope: { kind: 'project' },
		data: { count: annotations.length },
	});
}

function clearNormalizedAnnotations(project: DataRecord): void {
	project.timelineAnnotations = [];
	const selection = recordOrNull(project.selection);
	if (selection) selection.annotationIds = [];
}

function uniqueTrackId(used: Set<string>, base: string): string {
	let id = base;
	let suffix = 1;
	while (used.has(id)) id = `${base}-${++suffix}`;
	used.add(id);
	return id;
}

function addItem(report: DataRecord, item: DataRecord): void {
	addAup4CompatibilityItem(report, item);
}

function recordArray(value: unknown, name: string): DataRecord[] {
	if (!Array.isArray(value)) throw new TypeError(`${name} must be an array.`);
	return value.map((candidate, index) => {
		if (!isNonArrayObject(candidate)) {
			throw new TypeError(`${name}[${index}] must be an object.`);
		}
		return candidate as DataRecord;
	});
}

function recordOrNull(value: unknown): DataRecord | null {
	return isNonArrayObject(value) ? value as DataRecord : null;
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.map(String) : [];
}

function canonicalId(value: unknown, name: string): string {
	if (!isNonEmptyString(value) || value !== value.trim()) throw new TypeError(`${name} must be a canonical ID.`);
	return value;
}
