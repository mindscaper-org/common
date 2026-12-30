/* SPDX-License-Identifier: AGPL-3.0-only */

import { audacityAnnotationGeometry } from './audacity-annotation-interchange.ts';
import { audacityXmlAttribute, audacityXmlChildren } from './audacity-binary-xml.js';
import type { RuntimeTimelineAnnotationProjection } from './runtime-timeline-annotation-projection.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

type Annotation = RuntimeTimelineAnnotationProjection;
type DataRecord = Readonly<Record<string, unknown>>;
const attribute = audacityXmlAttribute as unknown as (node: DataRecord, name: string, fallback?: unknown) => unknown;
const children = audacityXmlChildren as unknown as (node: DataRecord, name: string) => DataRecord[];

/** Group only living annotations that still own every slot of one imported label track. */
export function retainedNativeAudacityLabelTracks(
	annotations: readonly Annotation[],
	sampleRate: unknown,
	trackIds: ReadonlySet<string>,
) {
	if (typeof sampleRate !== 'number' || !isSafeIntegerInRange(sampleRate, 1)) return [];
	const groups = new Map<string, Annotation[]>();
	for (const annotation of annotations) {
		const key = annotation.batchId === null ? `annotation/${annotation.id}` : `batch/${annotation.batchId}`;
		const group = groups.get(key) ?? [];
		group.push(annotation);
		groups.set(key, group);
	}
	const owners = new Map<number, ReturnType<typeof nativeTrack>>();
	for (const group of groups.values()) {
		const parsed = nativeTrack(group, sampleRate, trackIds);
		if (parsed) owners.set(parsed.index, owners.has(parsed.index) ? null : parsed);
	}
	return [...owners.values()].flatMap(track => track ? [track] : []).sort((left, right) => left.index - right.index);
}

function nativeTrack(annotations: readonly Annotation[], sampleRate: number, trackIds: ReadonlySet<string>) {
	const members = annotations.map(annotation => nativeMember(annotation, sampleRate, annotations.length, trackIds));
	const first = members.find(member => member?.ordinal === 0);
	if (!first) return null;
	const track = audacityNode(record(record(first.nativeLabel.track)?.aup4LabelTrack), 'labeltrack');
	if (!track || children(track, 'label').length !== members.length) return null;
	const indices = new Set<number>();
	const ordered = [];
	for (const member of members) {
		if (!member || member.index !== first.index || member.afterTrackId !== first.afterTrackId
			|| member.nativeLabel.trackName !== first.nativeLabel.trackName || indices.has(member.ordinal)) return null;
		indices.add(member.ordinal);
		ordered.push(member);
	}
	const rawHeight = Number(attribute(track, 'height', 96));
	const name = first.nativeLabel.trackName;
	if (typeof name !== 'string' || name !== attribute(track, 'name', name)) return null;
	ordered.sort((left, right) => left.ordinal - right.ordinal);
	if (ordered.some(member => member.moved)) ordered.sort((left, right) => left.timing.startSeconds - right.timing.startSeconds);
	return {
		index: first.index,
		afterTrackId: first.afterTrackId,
		name,
		height: Number.isFinite(rawHeight) && rawHeight >= 40 ? Math.round(rawHeight) : 96,
		collapsed: attribute(track, 'minimized', rawHeight === 40) === true,
		selected: attribute(track, 'isSelected', false) === true,
		members: ordered,
	};
}

function nativeMember(annotation: Annotation, sampleRate: number, count: number, trackIds: ReadonlySet<string>) {
	const nativeLabel = record(annotation.opaqueExtensions.audacityLabel);
	const binding = record(annotation.opaqueExtensions.audacityLabelTrackBinding);
	if (!nativeLabel || !binding || binding.id !== annotation.id || binding.sequenceId !== annotation.sequenceId
		|| binding.batchId !== annotation.batchId || binding.sampleRate !== sampleRate || binding.count !== count
		|| (annotation.batchId === null) !== (count === 1) || annotation.anchor !== 'sample') return null;
	const { afterTrackId } = binding;
	if (afterTrackId !== null && (typeof afterTrackId !== 'string' || !trackIds.has(afterTrackId))) return null;
	const { trackIndex: index, labelIndex: ordinal } = nativeLabel;
	if (typeof index !== 'number' || !isSafeIntegerInRange(index, 0)
		|| typeof ordinal !== 'number' || !isSafeIntegerInRange(ordinal, 0) || ordinal >= count) return null;
	const label = audacityNode(record(record(nativeLabel.label)?.aup4Label), 'label');
	if (!label || attribute(label, 'title', '') !== nativeLabel.originalTitle) return null;
	const startSeconds = attribute(label, 't', 0);
	const endSeconds = attribute(label, 't1', startSeconds);
	if (typeof startSeconds !== 'number' || !Number.isFinite(startSeconds)
		|| typeof endSeconds !== 'number' || !Number.isFinite(endSeconds) || endSeconds < startSeconds) return null;
	const member = { index, ordinal, afterTrackId, annotation, nativeLabel };
	try {
		if (matchesAnnotationGeometry(annotation, startSeconds, endSeconds, sampleRate)) {
			return { ...member, moved: false, timing: { startSeconds, endSeconds } };
		}
		const currentStart = annotation.timelineStartFrame / sampleRate;
		const currentEnd = annotation.timelineEndFrame / sampleRate;
		if (!matchesAnnotationGeometry(annotation, currentStart, currentEnd, sampleRate)) return null;
		return { ...member, moved: true, timing: { startSeconds: currentStart, endSeconds: currentEnd } };
	} catch { return null; }
}

function matchesAnnotationGeometry(annotation: Annotation, startSeconds: number, endSeconds: number, sampleRate: number): boolean {
	const geometry = audacityAnnotationGeometry(startSeconds, endSeconds, sampleRate);
	return geometry !== null && geometry.region === (annotation.kind === 'region')
		&& geometry.startFrame === annotation.timelineStartFrame && geometry.endFrame === annotation.timelineEndFrame;
}

function audacityNode(entry: DataRecord | null, name: string): DataRecord | null {
	const node = record(entry?.node);
	return entry?.kind === 'node' && node?.name === name && Array.isArray(node.content) ? node : null;
}

function record(value: unknown): DataRecord | null {
	return isNonArrayObject(value) ? value as DataRecord : null;
}
