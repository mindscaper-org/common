/* SPDX-License-Identifier: AGPL-3.0-only */

import { audacityXmlAttribute } from './audacity-binary-xml.js';
import type { ClipFadeShape } from './clip-fade-shape.ts';
import { secondsToSampleFrame } from './timeline-time.ts';
import { isFiniteNumber } from '../foundation/scalar-admission.ts';

type Attribute = Readonly<{ kind: 'attribute'; name: string; type: 'double' | 'int'; value: number; digits?: number }>;
interface FadeFields {
	readonly fadeInFrames?: number;
	readonly fadeOutFrames?: number;
	readonly fadeInShape?: ClipFadeShape;
	readonly fadeOutShape?: ClipFadeShape;
}

// Audacity 4.1 ClipFades.h stores these enum values in waveclip attributes.
const SHAPES = [undefined, 'audacity-logarithmic', 'audacity-exponential', 'square-root', 1, 2] as const;
const FIELD_NAMES = new Set(['fadeIn', 'fadeOut', 'fadeInType', 'fadeOutType']);
const readAttribute = audacityXmlAttribute as (node: unknown, name: string, fallback?: unknown) => unknown;

export function readAup4ClipFades(node: unknown, sampleRate: number, duration: number): FadeFields {
	const incoming = readLength('fadeIn', duration);
	const outgoing = readLength('fadeOut', duration - incoming);
	const inShape = readShape('fadeInType');
	const outShape = readShape('fadeOutType');
	return {
		...(incoming > 0 && { fadeInFrames: incoming, ...(inShape === undefined ? {} : { fadeInShape: inShape }) }),
		...(outgoing > 0 && { fadeOutFrames: outgoing, ...(outShape === undefined ? {} : { fadeOutShape: outShape }) }),
	};

	function readLength(name: string, limit: number): number {
		const seconds = readAttribute(node, name, 0);
		return isFiniteNumber(seconds) && seconds > 0
			? secondsToSampleFrame(Math.min(seconds, limit / sampleRate), sampleRate, 'point') : 0;
	}
	function readShape(name: string): ClipFadeShape | undefined {
		const value = readAttribute(node, name, 5);
		return typeof value === 'number' && Number.isInteger(value) ? SHAPES[value] ?? (value === 0 ? undefined : 2) : 2;
	}
}

export function aup4OpaqueClipAttributesWithoutFades(entries: readonly { readonly name?: string }[] | undefined) {
	return entries?.filter(({ name }) => name === undefined || !FIELD_NAMES.has(name));
}

export function aup4ClipFadesMatch(left: unknown, right: unknown): boolean {
	return [...FIELD_NAMES].every(name => readAttribute(left, name) === readAttribute(right, name));
}

/** Preserve exactly representable edges and leave custom/overlapping fades to the envelope writer. */
export function editableAup4ClipFades(
	clip: FadeFields & { readonly durationFrames: number },
	crossfade: { readonly crossfadeInRanges?: readonly unknown[]; readonly crossfadeOutRanges?: readonly unknown[] } | undefined,
): Readonly<{ fadeInFrames: number; fadeOutFrames: number }> {
	const incoming = clip.fadeInFrames ?? 0;
	const outgoing = clip.fadeOutFrames ?? 0;
	if (incoming + outgoing > clip.durationFrames) return { fadeInFrames: 0, fadeOutFrames: 0 };
	return {
		fadeInFrames: !crossfade?.crossfadeInRanges?.length && SHAPES.some(shape => shape === clip.fadeInShape) ? incoming : 0,
		fadeOutFrames: !crossfade?.crossfadeOutRanges?.length && SHAPES.some(shape => shape === clip.fadeOutShape) ? outgoing : 0,
	};
}

export function writeAup4ClipFades(clip: FadeFields, sampleRate: number): readonly Attribute[] {
	const attributes: Attribute[] = [];
	for (const [name, frames, shape] of [
		['fadeIn', clip.fadeInFrames, clip.fadeInShape],
		['fadeOut', clip.fadeOutFrames, clip.fadeOutShape],
	] as const) {
		const type = SHAPES.findIndex(candidate => candidate === shape);
		if (!frames || type < 0) continue;
		attributes.push({ kind: 'attribute', name, type: 'double', value: frames / sampleRate, digits: 8 },
			{ kind: 'attribute', name: `${name}Type`, type: 'int', value: type });
	}
	return attributes;
}
