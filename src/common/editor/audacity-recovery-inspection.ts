/* SPDX-License-Identifier: AGPL-3.0-only */

import { decodeAudacityBinaryXml, audacityXmlAttribute, audacityXmlChildren } from './audacity-binary-xml.js';
import { createAup4DatabaseAdapter } from './aup4-database-sql.js';
import { SAMPLE_BYTES, validateAup4References } from './aup4-database-validation.js';
import { recoverAudacityProjectDatabase } from './audacity-project-recovery.ts';
import { inspectRecoverableAudacityBlock } from './audacity-project-recovery-audio.ts';
import { AUP4_HISTORY_DEPTH } from './aup4-profile-values.js';
import { resolveAudacityRecoverySpans, type AudacityRecoveryNode as Node } from './audacity-recovery-spans.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

export interface AudacityMissingRange {
	readonly blockId: number; readonly samples: number; readonly track: string; readonly clip: string;
	readonly startSeconds: number; readonly endSeconds: number;
	readonly valueOffset: number; readonly type: string;
}
export interface AudacityRecoveryInspection {
	readonly integrity: string; readonly integrityMessages: readonly string[];
	readonly activeDocument: string; readonly canRepair: boolean; readonly tracks: number; readonly clips: number;
	readonly nativeCopyVerified: boolean; readonly walTailOmitted?: true;
	readonly blockRows: number; readonly orphanBlocks: number;
	readonly documents: readonly Readonly<{ source: string; readable: boolean; missingBlocks: number }>[];
	readonly missing: readonly AudacityMissingRange[];
}

const attr = audacityXmlAttribute as (node: Node, name: string, fallback?: unknown) => unknown;
const children = audacityXmlChildren as unknown as (node: Node, name: string) => Node[];

/** A read-only diagnostic; native repair is deliberately narrower than editing-copy salvage. */
export function inspectAudacityRecovery(database: unknown): AudacityRecoveryInspection {
	recoverAudacityProjectDatabase(database); // Reuse format, schema and future-version admission.
	const sql = createAup4DatabaseAdapter(database);
	const integrityMessages = sql.rows('PRAGMA integrity_check(100)').map((row: unknown[]) => String(row[0]));
	const integrity = integrityMessages.length === 1 && integrityMessages[0] === 'ok' ? 'ok' : 'failed';
	const blockFrames = new Map<number, number | undefined>();
	for (const [id, format, bytes] of sql.rows(`SELECT blockid, sampleformat,
		CASE WHEN typeof(samples) = 'blob' THEN length(samples) ELSE 0 END FROM sampleblocks`) as unknown[][]) {
		const frames = Number(bytes) / SAMPLE_BYTES[Number(format) as keyof typeof SAMPLE_BYTES];
		blockFrames.set(Number(id), isSafeIntegerInRange(frames, 1) ? frames : undefined);
	}
	const activeDocument = Number(sql.value('SELECT count(*) FROM autosave WHERE id=1')) ? 'autosave' : 'project';
	const referenced = new Set<number>(), missing: AudacityMissingRange[] = [], documents: Array<{ source: string; readable: boolean; missingBlocks: number }> = [];
	let canRepair = integrity === 'ok', tracks = 0, clips = 0;
	for (const table of ['project', 'autosave', 'project_history']) {
		let rows: unknown[][];
		try { rows = sql.rows(table === 'project_history' ? `SELECT generation, dict, doc FROM project_history ORDER BY generation DESC LIMIT ${AUP4_HISTORY_DEPTH}` : `SELECT id, dict, doc FROM ${table} WHERE id=1`); }
		catch { if (table === activeDocument) canRepair = false; continue; }
		for (const [id, dictionary, document] of rows) {
			const summary = { source: table === 'project_history' ? `history ${String(id)}` : table, readable: false, missingBlocks: 0 };
			documents.push(summary);
			const active = table === activeDocument;
			try {
				const root = decodeAudacityBinaryXml(dictionary, document, { includeOffsets: true }).root as Node;
				if (root.name !== 'project') throw new Error('No project root.');
				summary.readable = true;
				if (active) tracks = children(root, 'wavetrack').length;
				const absent = new Set<number>();
				for (const track of children(root, 'wavetrack')) {
					const rate = Number(attr(track, 'rate', attr(root, 'rate', 0)));
					if (!(rate > 0) || !Number.isFinite(rate)) throw new Error('Invalid track rate.');
					for (const clip of children(track, 'waveclip')) {
						if (active) clips++;
						visit(clip, track, rate, 0, root);
					}
				}
				summary.missingBlocks = absent.size;
				if (active) validateAup4References(database, root, { includeNestedWaveClips: true, allowMissingSampleBlocks: false });

				function visit(clip: Node, track: Node, rate: number, parentOffset: number, root: Node): void {
					const offset = parentOffset + Number(attr(clip, 'offset', 0));
					let stretch = Number(attr(clip, 'clipStretchRatio', 1));
					const rawTempo = Number(attr(clip, 'rawAudioTempo', 0));
					const tempo = Number(attr(clip, 'clipTempo', attr(clip, 'clipStretchToMatchTempo', true) ? attr(root, 'time_signature_tempo', 120) : 0));
					if (rawTempo > 0 && tempo > 0) stretch *= rawTempo / tempo;
					if (!Number.isFinite(offset) || !Number.isFinite(stretch) || stretch <= 0) throw new Error('Invalid clip timing.');
					for (const sequence of children(clip, 'sequence')) {
						const spans = resolveAudacityRecoverySpans(children(sequence, 'waveblock'), Number(attr(sequence, 'numsamples', 0)), id => blockFrames.get(id));
						for (const { block, blockId, start, samples } of spans) {
							if (blockId === 0 || blockId < 0 && -blockId !== samples) throw new Error('Invalid silent block.');
							if (blockId < 0) continue;
							referenced.add(blockId);
							if (blockFrames.has(blockId)) {
								if (active) {
									const audio = inspectRecoverableAudacityBlock(database, blockId);
									if (!audio || audio.usableFrames < samples || audio.nonFiniteSamples || audio.unreadableRanges.length) canRepair = false;
								}
								continue;
							}
							absent.add(blockId);
							if (!active) continue;
							const entry = block.content.filter(item => item.kind === 'attribute' && item.name === 'blockid').at(-1);
							if (!entry || !['int', 'long', 'long-long'].includes(entry.type ?? '') || entry.valueOffset == null || entry.type !== 'long-long' && samples > 0x7fffffff) canRepair = false;
							missing.push({ blockId, samples, track: String(attr(track, 'name', '')), clip: String(attr(clip, 'name', '')),
								startSeconds: offset + start * stretch / rate, endSeconds: offset + (start + samples) * stretch / rate,
								valueOffset: entry?.valueOffset ?? -1, type: entry?.type ?? '' });
							if (entry) entry.value = -samples;
						}
					}
					for (const nested of children(clip, 'waveclip')) visit(nested, track, rate, offset, root);
				}
			} catch { summary.readable = false; if (active) canRepair = false; }
		}
	}
	return { integrity, integrityMessages, activeDocument, canRepair: canRepair && missing.length > 0, tracks, clips,
		nativeCopyVerified: canRepair && missing.length === 0 && documents.some(item => item.source === activeDocument && item.readable),
		blockRows: blockFrames.size, orphanBlocks: [...blockFrames.keys()].filter(id => !referenced.has(id)).length, documents, missing };
}
