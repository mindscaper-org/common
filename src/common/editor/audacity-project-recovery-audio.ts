/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAup4DatabaseAdapter } from './aup4-database-sql.js';
import { decodeAudacitySampleBlock } from './audacity-sample-block.js';
import { AUP4_IMPORT_CHUNK_FRAMES, type Aup4ImportBlock } from './aup4-import-plan.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';
import { dataViewOf } from '../foundation/data-view.ts';
import { compareNumbersAscending } from '../foundation/number-order.ts';

interface DatabaseAdapter { rows(sql: string, bind?: number[]): unknown[][] }
export interface RecoveredAudacityBlock {
	readonly blockId: number;
	readonly sampleFormat: number;
	readonly byteLength: number;
	readonly usableFrames: number;
	readonly verifiedPageExtent?: Readonly<{ firstFiniteAudioFrame: number | null; rawReadableFrames: number }>;
	readonly unreadableRanges: readonly Readonly<{ start: number; end: number }>[];
	readonly nonFiniteSamples: number;
}

/** Probe PCM in bounded ranges before publishing a recovery loss report. */
export function inspectRecoverableAudacityBlock(database: unknown, blockId: number): RecoveredAudacityBlock | null {
	const adapter = createAup4DatabaseAdapter(database) as DatabaseAdapter;
	let row: unknown[] | undefined;
	try { row = adapter.rows('SELECT sampleformat, length(samples) FROM sampleblocks WHERE blockid = ? LIMIT 1', [blockId])[0]; }
	catch { return null; }
	if (!row) return null;
	const sampleFormat = Number(row[0]), byteLength = Number(row[1]);
	if (![0x00020001, 0x00040001, 0x0004000f].includes(sampleFormat)
		|| !isSafeIntegerInRange(byteLength, 0)) return null;
	const bytesPerSample = sampleFormat >>> 16;
	const usableFrames = Math.floor(byteLength / bytesPerSample);
	// Each pull stays bounded even for a nonstandard large block. Dropping a
	// readable block because of its size would invent audio loss during recovery.
	const unreadableRanges: Array<{ start: number; end: number }> = [];
	let nonFiniteSamples = 0;
	for (let start = 0; start < usableFrames; start += AUP4_IMPORT_CHUNK_FRAMES) {
		const end = Math.min(usableFrames, start + AUP4_IMPORT_CHUNK_FRAMES);
		try {
			const bytes = adapter.rows('SELECT substr(samples, ?, ?) FROM sampleblocks WHERE blockid = ? LIMIT 1',
				[start * bytesPerSample + 1, (end - start) * bytesPerSample, blockId])[0]?.[0];
			if (!(bytes instanceof Uint8Array) || bytes.byteLength !== (end - start) * bytesPerSample) throw new Error('Unreadable PCM range.');
			if (sampleFormat === 0x0004000f) {
				const view = dataViewOf(bytes);
				for (let offset = 0; offset < bytes.byteLength; offset += 4) {
					if (!Number.isFinite(view.getFloat32(offset, true))) nonFiniteSamples += 1;
				}
			}
		} catch { unreadableRanges.push({ start, end }); }
	}
	return { blockId, sampleFormat, byteLength, usableFrames, unreadableRanges, nonFiniteSamples };
}

/** Preserve readable prefixes and exact timing; substitute only inventoried damage. */
export function readRecoveredAudacitySamples(
	database: unknown, inventory: ReadonlyMap<number, RecoveredAudacityBlock>,
	block: Aup4ImportBlock, offset: number, frames: number,
): Float32Array {
	if (!isSafeIntegerInRange(offset, 0) || !isSafeIntegerInRange(frames, 1)
		|| frames > AUP4_IMPORT_CHUNK_FRAMES || offset + frames > block.frameCount) throw new RangeError('Invalid recovered Audacity sample range.');
	const recovered = inventory.get(block.blockId);
	if (!recovered) throw new Error(`Audacity sample block ${block.blockId} was not inventoried for recovery.`);
	const output = new Float32Array(frames);
	for (const { start, bytes } of readableSqlAudacityPcm(database, recovered, offset, offset + frames)) {
		output.set(decodeAudacitySampleBlock(bytes, recovered.sampleFormat, { maxSamples: AUP4_IMPORT_CHUNK_FRAMES }), start - offset);
	}
	return output;
}

/** Count only the requested partial prefixes, scanning each readable range once. */
export function countAudacityNonFinitePrefixes(lengths: readonly number[], ranges: Iterable<Readonly<{ start: number; bytes: Uint8Array }>>): ReadonlyMap<number, number> {
	const requests = [...new Set(lengths)].sort(compareNumbersAscending);
	const result = new Map<number, number>();
	const maximum = requests.at(-1) ?? 0;
	let index = 0, count = 0;
	for (const { start, bytes } of ranges) {
		const end = Math.min(start + bytes.byteLength / 4, maximum);
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		let frame = start;
		for (; index < requests.length && requests[index]! <= end; index++) {
			const request = requests[index]!;
			countThrough(request);
			result.set(request, count);
		}
		countThrough(end);
		if (index === requests.length) break;
		function countThrough(boundary: number): void {
			for (; frame < boundary; frame++) if (!Number.isFinite(view.getFloat32((frame - start) * 4, true))) count++;
		}
	}
	for (; index < requests.length; index++) result.set(requests[index]!, count);
	return result;
}

export function* readableSqlAudacityPcm(database: unknown, recovered: RecoveredAudacityBlock, offset: number, requestedEnd: number) {
	const end = Math.min(requestedEnd, recovered.usableFrames);
	if (end <= offset) return;
	const adapter = createAup4DatabaseAdapter(database) as DatabaseAdapter;
	const width = recovered.sampleFormat >>> 16;
	let start = offset;
	for (const gap of [...recovered.unreadableRanges, { start: end, end }]) {
		const rangeEnd = Math.min(end, gap.start);
		for (let frame = start; frame < rangeEnd; frame += AUP4_IMPORT_CHUNK_FRAMES) {
			const size = Math.min(rangeEnd - frame, AUP4_IMPORT_CHUNK_FRAMES) * width;
			const row = adapter.rows('SELECT sampleformat, length(samples), substr(samples, ?, ?) FROM sampleblocks WHERE blockid = ? LIMIT 1',
				[frame * width + 1, size, recovered.blockId])[0];
			if (Number(row?.[0]) !== recovered.sampleFormat || Number(row?.[1]) !== recovered.byteLength
				|| !(row?.[2] instanceof Uint8Array) || row[2].byteLength !== size) {
				throw new Error('Audacity PCM changed after recovery inspection.');
			}
			yield { start: frame, bytes: row[2] };
		}
		start = Math.max(start, gap.end);
		if (start >= end) break;
	}
}
