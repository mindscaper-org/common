/* SPDX-License-Identifier: AGPL-3.0-only */

import { audacityXmlAttribute } from './audacity-binary-xml.js';

export interface AudacityRecoveryNode {
	name: string;
	content: Array<{ kind: string; name?: string; type?: string; value?: unknown; valueOffset?: number; node?: AudacityRecoveryNode }>;
}

interface BlockSpan {
	readonly block: AudacityRecoveryNode;
	readonly blockId: number;
	readonly start: number;
	readonly samples: number;
}
const attribute = audacityXmlAttribute as (node: AudacityRecoveryNode, name: string, fallback?: unknown) => unknown;

/** Reconstruct spans without changing authored XML attributes or their byte offsets. */
export function resolveAudacityRecoverySpans(
	blocks: readonly AudacityRecoveryNode[], length: number, storedSamples: (id: number) => number | undefined,
): BlockSpan[] {
	const references = blocks.map(block => {
		const blockId = Number(attribute(block, 'blockid', 0));
		const authoredStart = attribute(block, 'start', null);
		const start = authoredStart === null ? null : Number(authoredStart);
		if (!Number.isSafeInteger(blockId) || start !== null && (!Number.isSafeInteger(start) || start < 0)) {
			throw new Error('Invalid Audacity block position or ID.');
		}
		return { block, blockId, start };
	});
	if (!Number.isSafeInteger(length) || length < 0 || length > 0 && !references.length
		|| (references[0]?.start ?? 0) !== 0) throw new Error('Invalid Audacity sequence length or first block position.');

	const spans: BlockSpan[] = [];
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
		// Authored starts and the sequence end bound each region. Only a
		// single unknown block length can be derived from its remaining frames.
		const counts: Array<number | undefined> = [];
		let remaining = boundary - position, unknownLength = false;
		for (let blockIndex = regionIndex; blockIndex < index; blockIndex++) {
			const { block, blockId } = references[blockIndex]!;
			const declared = attribute(block, 'length', null);
			const samples = declared !== null ? Number(declared)
				: blockId < 0 ? -blockId : blockId > 0 ? storedSamples(blockId) : undefined;
			if (samples === undefined) {
				if (unknownLength) throw new Error('Ambiguous implicit Audacity block positions.');
				unknownLength = true;
			} else {
				if (!Number.isSafeInteger(samples) || samples < 1) throw new Error('Invalid Audacity block length.');
				remaining -= samples;
			}
			counts.push(samples);
		}
		if (unknownLength ? remaining <= 0 : remaining !== 0) throw new Error('Audacity block lengths do not match their sequence positions.');
		for (const [offset, samples] of counts.entries()) {
			const { block, blockId } = references[regionIndex + offset]!;
			const span = samples ?? remaining;
			spans.push({ block, blockId, start: position, samples: span });
			position += span;
		}
		regionIndex = index;
	}
	return spans;
}
