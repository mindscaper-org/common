/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	AUDIO_EDITOR_TIMELINE_ANNOTATION_LIMITS,
	createTimelineAnnotationsV11,
	type TimelineAnnotationV11,
} from './timeline-annotation.ts';
import { secondsToSampleFrame, type HoldTempoMap } from './timeline-time.ts';
import { audacityXmlAttribute, audacityXmlChildren } from './audacity-binary-xml.js';
import { addAup4CompatibilityItem } from './aup4-profile.js';
import { aup4GroupId } from './aup4-group-id.ts';
import { createLabelTrack } from './project-media-factory.ts';
import { withTimelineMarkerGroup } from './timeline-marker-groups.ts';

const INVALID_ANNOTATION_NAME_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const xmlChildren = audacityXmlChildren as unknown as (node: unknown, name?: string | null) => unknown[];
const xmlAttribute = audacityXmlAttribute as unknown as (node: unknown, name: string, fallback?: unknown) => unknown;

export interface AudacityAnnotationLabelInput {
	readonly title?: unknown;
	readonly startSeconds?: unknown;
	readonly endSeconds?: unknown;
	readonly selected?: unknown;
	readonly groupId?: string | null;
	readonly opaqueExtensions?: unknown;
	readonly retainCrossingTiming?: boolean;
}

export interface AudacityAnnotationTrackInput {
	readonly name?: unknown;
	readonly selected?: unknown;
	readonly labels?: readonly AudacityAnnotationLabelInput[];
	readonly opaqueExtensions?: unknown;
}

export interface AudacityAnnotationImportContext {
	readonly sampleRate: number;
	readonly tempoMap: HoldTempoMap;
	readonly sequenceId: string;
	readonly sequenceIds?: readonly string[];
	readonly idFactory: (prefix: string) => string;
}

export interface AudacityAnnotationImportResult {
	readonly annotations: readonly TimelineAnnotationV11[];
	readonly selectedAnnotationIds: readonly string[];
	readonly sourceTrackCount: number;
}

/** Read AUP4 label tracks without letting the near-limit project decoder own conversion policy. */
export function readAup4AnnotationTracks(
	root: unknown,
	compatibilityReport: Record<string, unknown>,
	opaqueNode: (node: unknown) => unknown,
	context: Readonly<{
		idFactory: (prefix: string) => string;
		retainEmptyTrack: (node: unknown, track: ReturnType<typeof createLabelTrack>, selected: boolean) => void;
	}>,
): readonly AudacityAnnotationTrackInput[] {
	if (typeof opaqueNode !== 'function') throw new TypeError('AUP4 annotation import requires an opaque-node adapter.');
	return xmlChildren(root, 'labeltrack').map((labelNode, index) => {
		const labels = xmlChildren(labelNode, 'label').map((node) => ({
			title: String(xmlAttribute(node, 'title', '')),
			startSeconds: finiteNumber(xmlAttribute(node, 't', 0), 'AUP4 label start'),
			endSeconds: finiteNumber(
				xmlAttribute(node, 't1', xmlAttribute(node, 't', 0)),
				'AUP4 label end',
			),
			selected: Boolean(xmlAttribute(node, 'isSelected', false)),
			groupId: aup4GroupId(xmlAttribute(node, 'groupId', -1)),
			opaqueExtensions: { aup4Label: opaqueNode(node) },
			retainCrossingTiming: true,
		}));
		const omitted = labels.filter(label => label.endSeconds < 0 || label.startSeconds < 0 && label.endSeconds === 0).length;
		const trimmed = labels.filter(label => label.startSeconds < 0 && label.endSeconds > 0).length;
		const retained = labels.length - omitted;
		if (retained) addAup4CompatibilityItem(compatibilityReport, {
			code: 'AUDACITY_LABEL_TRACK_CONVERTED_TO_TIMELINE_ANNOTATIONS',
			severity: 'info',
			disposition: 'converted',
			scope: { kind: 'label-track', trackIndex: index },
			data: { labelCount: retained, sharedBatchIdentity: labels.length > 1 },
		});
		for (const [count, disposition, code] of [[omitted, 'omitted', 'AUDACITY_LABELS_BEFORE_ZERO_OMITTED'],
			[trimmed, 'converted', 'AUDACITY_LABELS_BEFORE_ZERO_TRIMMED']] as const) if (count) {
			addAup4CompatibilityItem(compatibilityReport, { code, severity: disposition === 'omitted' ? 'warning' : 'info', disposition,
				scope: { kind: 'label-track', trackIndex: index }, data: { labelCount: count } });
		}
		const track = {
			name: String(xmlAttribute(labelNode, 'name', `Labels ${String(index + 1)}`)),
			selected: Boolean(xmlAttribute(labelNode, 'isSelected', false)),
			labels,
			opaqueExtensions: { aup4LabelTrack: opaqueNode(labelNode) },
		};
		if (!labels.length) {
			const height = Number(xmlAttribute(labelNode, 'height', 96));
			context.retainEmptyTrack(labelNode, createLabelTrack({
				id: context.idFactory('track'), name: track.name,
				height: Number.isFinite(height) && height > 0 ? Math.max(40, Math.round(height)) : 96,
				collapsed: Boolean(xmlAttribute(labelNode, 'minimized', height === 40)),
				labels: [], opaqueExtensions: track.opaqueExtensions,
			}), track.selected);
		}
		return track;
	});
}

/** Convert Audacity label-track peers into fresh, batch-associated V11 annotations. */
export function createAudacityAnnotationImport(
	tracks: readonly AudacityAnnotationTrackInput[],
	context: AudacityAnnotationImportContext,
): AudacityAnnotationImportResult {
	if (!Array.isArray(tracks)) throw new TypeError('Audacity annotation tracks must be an array.');
	const sampleRate = positiveSafeInteger(context.sampleRate, 'Audacity annotation sampleRate');
	const sequenceId = canonicalId(context.sequenceId, 'Audacity annotation sequenceId');
	if (typeof context.idFactory !== 'function') throw new TypeError('Audacity annotation import requires an ID factory.');
	const candidates: Record<string, unknown>[] = [];
	const selectedAnnotationIds: string[] = [];
	let sourceTrackCount = 0;
	for (const [trackIndex, track] of tracks.entries()) {
		if (!track || typeof track !== 'object') {
			throw new TypeError(`Audacity annotation track ${String(trackIndex)} must be an object.`);
		}
		const labels = track.labels ?? [];
		if (!Array.isArray(labels)) throw new TypeError(`Audacity annotation track ${String(trackIndex)} labels must be an array.`);
		if (!labels.length) continue;
		sourceTrackCount += 1;
		const batchId = labels.length > 1
			? canonicalId(context.idFactory('annotation-batch'), 'imported annotation batch ID')
			: null;
		const trackName = String(track.name ?? `Labels ${String(trackIndex + 1)}`);
		for (const [labelIndex, label] of labels.entries()) {
			if (!label || typeof label !== 'object') {
				throw new TypeError(`Audacity annotation label ${String(trackIndex)}:${String(labelIndex)} must be an object.`);
			}
			const originalStart = finiteNumber(label.startSeconds, 'Audacity label startSeconds');
			const endSeconds = finiteNumber(label.endSeconds ?? originalStart, 'Audacity label endSeconds');
			if (endSeconds < originalStart) throw new RangeError('Audacity label endSeconds cannot precede startSeconds.');
			if (endSeconds < 0 || (originalStart < 0 && endSeconds === 0)) continue;
			const startSeconds = Math.max(0, originalStart);
			const startFrame = secondsToSampleFrame(startSeconds, sampleRate, 'point');
			const resolvedEndFrame = secondsToSampleFrame(endSeconds, sampleRate, 'point');
			const positiveRegion = endSeconds > startSeconds;
			const endFrame = positiveRegion && resolvedEndFrame <= startFrame
				? safeAdd(startFrame, 1, 'minimum Audacity annotation region end')
				: resolvedEndFrame;
			const id = canonicalId(context.idFactory('annotation'), 'imported annotation ID');
			const originalTitle = String(label.title ?? '');
			const common = {
				id,
				sequenceId,
				name: canonicalAnnotationName(originalTitle),
				color: 'auto' as const,
				batchId,
				opaqueExtensions: withTimelineMarkerGroup({
					...(label.retainCrossingTiming && originalStart < 0 ? {
						audacityOriginCrossing: { id, sequenceId, sampleRate, startSeconds: originalStart, endSeconds },
					} : {}),
					audacityLabel: {
						trackName,
						trackIndex,
						labelIndex,
						originalTitle,
						label: cloneOpaque(label.opaqueExtensions),
						...(labelIndex === 0 ? { track: cloneOpaque(track.opaqueExtensions) } : {}),
					},
				}, label.groupId ?? null),
			};
			candidates.push(positiveRegion
				? { ...common, kind: 'region', anchor: 'sample', startFrame, endFrame }
				: { ...common, kind: 'marker', anchor: 'sample', positionFrame: startFrame });
			if (Boolean(track.selected) || Boolean(label.selected)) selectedAnnotationIds.push(id);
		}
	}
	const annotations = createTimelineAnnotationsV11(candidates, {
		tempoMap: context.tempoMap,
		sampleRate,
		sequenceIds: context.sequenceIds ?? [sequenceId],
	});
	return Object.freeze({
		annotations,
		selectedAnnotationIds: Object.freeze(selectedAnnotationIds),
		sourceTrackCount,
	});
}

/** Use the native label text while its editable annotation name still matches the import. */
export function audacityAnnotationExportTitle(annotation: Pick<TimelineAnnotationV11, 'name' | 'opaqueExtensions'>): string {
	const label = annotation.opaqueExtensions.audacityLabel;
	if (label && typeof label === 'object' && 'originalTitle' in label && typeof label.originalTitle === 'string'
		&& canonicalAnnotationName(label.originalTitle) === annotation.name) return label.originalTitle;
	return annotation.name;
}

/** Recover signed native seconds when the annotation still has its imported editing geometry. */
export function audacityAnnotationExportOriginCrossing(annotation: TimelineAnnotationV11, sampleRate: unknown) {
	if (annotation.kind !== 'region' || annotation.anchor !== 'sample' || annotation.startFrame !== 0
		|| typeof sampleRate !== 'number') return null;
	const origin = annotation.opaqueExtensions.audacityOriginCrossing;
	if (!origin || typeof origin !== 'object' || Array.isArray(origin)) return null;
	const { id, sequenceId, sampleRate: importedRate, startSeconds, endSeconds } = origin as Record<string, unknown>;
	if (id !== annotation.id || sequenceId !== annotation.sequenceId || importedRate !== sampleRate
		|| typeof startSeconds !== 'number' || !Number.isFinite(startSeconds) || startSeconds >= 0
		|| typeof endSeconds !== 'number' || !Number.isFinite(endSeconds) || endSeconds <= 0) return null;
	let endFrame: number;
	try {
		endFrame = Math.max(1, secondsToSampleFrame(endSeconds, sampleRate, 'point'));
	} catch {
		return null;
	}
	return endFrame === annotation.endFrame ? { startSeconds, endSeconds } : null;
}

function canonicalAnnotationName(value: string): string {
	return value.replace(INVALID_ANNOTATION_NAME_TEXT, ' ')
		.slice(0, AUDIO_EDITOR_TIMELINE_ANNOTATION_LIMITS.maximumNameCodeUnits)
		.replace(/[\uD800-\uDBFF]$/u, '')
		.trim();
}

function cloneOpaque(value: unknown): unknown {
	if (value === undefined) return {};
	try {
		return structuredClone(value);
	} catch {
		throw new TypeError('Audacity annotation opaque data must be cloneable.');
	}
}

function canonicalId(value: unknown, name: string): string {
	if (typeof value !== 'string' || !value || value !== value.trim()) throw new TypeError(`${name} must be a canonical ID.`);
	return value;
}

function finiteNumber(value: unknown, name: string): number {
	const number = Number(value);
	if (!Number.isFinite(number)) throw new RangeError(`${name} must be finite.`);
	return number;
}

function positiveSafeInteger(value: unknown, name: string): number {
	if (!Number.isSafeInteger(value) || Number(value) <= 0) throw new RangeError(`${name} must be a positive safe integer.`);
	return Number(value);
}

function safeAdd(value: number, increment: number, name: string): number {
	const result = value + increment;
	if (!Number.isSafeInteger(result) || result < 0) throw new RangeError(`${name} is outside the safe frame domain.`);
	return result;
}
