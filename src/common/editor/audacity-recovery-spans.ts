/* SPDX-License-Identifier: AGPL-3.0-only */

import { audacityXmlAttribute } from './audacity-binary-xml.js';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

export interface AudacityRecoveryNode {
	name: string;
	content: Array<{ kind: string; name?: string; type?: string; value?: unknown; valueOffset?: number; node?: AudacityRecoveryNode }>;
}

interface BlockSpan {
	readonly block: AudacityRecoveryNode;
	readonly blockId: number;
	readonly start: number;
	readonly samples: number;
	readonly aggregate?: {
		readonly removedBlocks: readonly AudacityRecoveryNode[];
		readonly blockIds: readonly number[];
		readonly silentFrames: number;
	};
}
interface BlockReference { readonly block: AudacityRecoveryNode; readonly blockId: number; readonly start: number | null }
interface EditingRecovery {
	readonly blockUnavailable: (id: number) => boolean;
	readonly unresolvedPageExtents: Set<number>;
}
const attribute = audacityXmlAttribute as (node: AudacityRecoveryNode, name: string, fallback?: unknown) => unknown;

/** Reconstruct spans without changing authored XML attributes or their byte offsets. */
export function resolveAudacityRecoverySpans(
	blocks: readonly AudacityRecoveryNode[], length: number, storedSamples: (id: number) => number | undefined,
	editing?: EditingRecovery,
): BlockSpan[] {
	const references = blocks.map(block => {
		const blockId = Number(attribute(block, 'blockid', 0));
		const authoredStart = attribute(block, 'start', null);
		const start = authoredStart === null ? null : Number(authoredStart);
		if (!Number.isSafeInteger(blockId) || start !== null && (!isSafeIntegerInRange(start, 0))) {
			throw new Error('Invalid Audacity block position or ID.');
		}
		return { block, blockId, start };
	});
	if (!isSafeIntegerInRange(length, 0) || length > 0 && !references.length
		|| (references[0]?.start ?? 0) !== 0) throw new Error('Invalid Audacity sequence length or first block position.');

	const spans: BlockSpan[] = [];
	let ambiguous = false;
	let regionIndex = 0, position = 0;
	for (let index = 1; index <= references.length; index++) {
		const boundary = index === references.length ? length : references[index]!.start;
		if (boundary === null) continue;
		if (boundary <= position || boundary > length) throw new Error('Invalid Audacity block positions.');
		if (index === regionIndex + 1) {
			const { block, blockId } = references[regionIndex]!;
			spans.push({ block, blockId, start: position, samples: boundary - position });
			position = boundary;
			regionIndex = index;
			continue;
		}
		// Native inspection needs an exact duration for each original reference.
		// An editing copy can replace a wholly unavailable interval as a unit.
		const counts: Array<number | undefined> = [];
		const unknown: number[] = [];
		let remaining = boundary - position;
		for (let blockIndex = regionIndex; blockIndex < index; blockIndex++) {
			const { block, blockId } = references[blockIndex]!;
			const declared = attribute(block, 'length', null);
			const samples = declared !== null ? Number(declared)
				: blockId < 0 ? -blockId : blockId > 0 ? storedSamples(blockId) : undefined;
			if (samples === undefined) {
				if (unknown.length && !editing) throw new Error('Ambiguous implicit Audacity block positions.');
				unknown.push(blockIndex - regionIndex);
			} else {
				if (!isSafeIntegerInRange(samples, 1)) throw new Error('Invalid Audacity block length.');
				remaining -= samples;
			}
			counts.push(samples);
		}
		if (remaining < unknown.length || !unknown.length && remaining !== 0) throw new Error('Audacity block lengths do not match their sequence positions.');
		const firstUnknown = unknown[0]!, lastUnknown = unknown.at(-1)!;
		const aggregate = unknown.length > 1 && editing
			? resolveUnavailableRun(references.slice(regionIndex + firstUnknown, regionIndex + lastUnknown + 1),
				counts.slice(firstUnknown, lastUnknown + 1), remaining, editing.blockUnavailable) : undefined;
		if (!aggregate && unknown.length > 1 && remaining !== unknown.length) {
			for (const offset of unknown) {
				const { blockId } = references[regionIndex + offset]!;
				if (blockId > 0) editing?.unresolvedPageExtents.add(blockId);
			}
			ambiguous = true;
			position = boundary;
			regionIndex = index;
			continue;
		}
		for (let offset = 0; offset < counts.length; offset++) {
			const { block, blockId } = references[regionIndex + offset]!;
			if (aggregate && offset === firstUnknown) {
				spans.push({ block, blockId: -aggregate.samples, start: position, samples: aggregate.samples, aggregate: aggregate.details });
				position += aggregate.samples;
				offset = lastUnknown;
				continue;
			}
			// With more than one unknown, an exact lower bound assigns one frame to each.
			const span = counts[offset] ?? (unknown.length > 1 ? 1 : remaining);
			spans.push({ block, blockId, start: position, samples: span });
			position += span;
		}
		regionIndex = index;
	}
	if (ambiguous) throw new Error('Ambiguous implicit Audacity block positions. Readable audio between unavailable blocks could not be placed.');
	return spans;
}

function resolveUnavailableRun(references: readonly BlockReference[], counts: readonly (number | undefined)[],
	remaining: number, isUnavailable: (blockId: number) => boolean,
): Readonly<{ samples: number; details: NonNullable<BlockSpan['aggregate']> }> | undefined {
	const blockIds: number[] = [], removedBlocks: AudacityRecoveryNode[] = [];
	let samples = remaining, authoredSilence = 0;
	for (const [index, { block, blockId }] of references.entries()) {
		if (blockId > 0 && !isUnavailable(blockId)) return undefined;
		if (index) removedBlocks.push(block);
		const count = counts[index] ?? 0;
		samples += count;
		if (blockId < 0 && count === -blockId) authoredSilence += count;
		else blockIds.push(blockId);
	}
	return { samples, details: { blockIds, removedBlocks, silentFrames: samples - authoredSilence } };
}
