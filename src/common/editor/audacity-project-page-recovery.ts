/* SPDX-License-Identifier: AGPL-3.0-only */

import { addAudacityPartialBlockLosses, recoverAudacityProjectDatabase } from './audacity-project-recovery.ts';
import { countAudacityNonFinitePrefixes, inspectRecoverableAudacityBlock, readRecoveredAudacitySamples, type RecoveredAudacityBlock } from './audacity-project-recovery-audio.ts';
import { AudacitySqlitePageError, createAudacitySqlitePageReader, type AudacityPageSamples } from './audacity-sqlite-page-reader.ts';
import { createAup4DatabaseAdapter } from './aup4-database-sql.js';
import { addAup4CompatibilityItem } from './aup4-profile.js';
import { decodeAudacitySampleBlock } from './audacity-sample-block.js';
import { AUP4_IMPORT_CHUNK_FRAMES, type Aup4ImportBlock } from './aup4-import-plan.ts';
import { crc32 } from './wavpack/pcm.js';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

interface RecoveryFile {
	readonly size: number;
	slice(start: number, end: number): Pick<Blob, 'arrayBuffer'>;
}
interface RecoveryContext {
	checkCancelled(): void;
	progress(value: number, phase: string): void;
}
interface PageBlock { readonly inventory: RecoveredAudacityBlock; readonly checksum: number; readonly readableBytes: number }

/** The ordinary recovery import: retain readable SQL ranges, then try live page chains. */
export async function recoverAudacityProjectWithPages(database: unknown, file: RecoveryFile,
	context: RecoveryContext = { checkCancelled() {}, progress() {} },
) {
	context.checkCancelled();
	let validation = recoverAudacityProjectDatabase(database);
	const damaged = new Set(validation.compatibilityReport.items.filter(item => item.code === 'RECOVERED_AUDIO_SILENCE')
		.flatMap(({ data }) => Array.isArray(data.blockIds) ? data.blockIds : [data.blockId]).map(Number).filter(id => id > 0));
	const { unresolvedPageExtents } = validation.recovery;
	for (const id of unresolvedPageExtents) damaged.add(id);
	const pages = new Map<number, PageBlock>();
	const verified = new Map<number, RecoveredAudacityBlock>();
	let raw: Awaited<ReturnType<typeof createAudacitySqlitePageReader>> | undefined;
	let cached: { blockId: number; block: AudacityPageSamples } | undefined;
	if (damaged.size) {
		context.progress(0, 'recovering');
		const adapter = createAup4DatabaseAdapter(database) as { value(sql: string): unknown };
		const root = Number(adapter.value("SELECT rootpage FROM sqlite_schema WHERE name='sampleblocks' AND type='table'"));
		try {
			raw = await createAudacitySqlitePageReader({ byteLength: file.size, async read(offset, length) {
				context.checkCancelled();
				const bytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
				context.checkCancelled();
				return bytes;
			} }, root);
		} catch (error) {
			// A damaged freelist cannot authorize deleted audio. Preserve SQL-only
			// recovery; cancellation, changed-source and storage failures stay errors.
			if (!(error instanceof AudacitySqlitePageError)) throw error;
		}
		let completed = 0;
		for (const blockId of damaged) {
			context.checkCancelled();
			const needsExtent = unresolvedPageExtents.has(blockId);
			const existing = validation.audio.get(blockId) ?? (raw && needsExtent ? inspectRecoverableAudacityBlock(database, blockId) : undefined);
			if (raw && (needsExtent || !existing || existing.unreadableRanges.length)) {
				const block = await raw.readSampleBlock(blockId);
				const inventory = block ? inspectPageBlock(blockId, block) : null;
				// Never discard surviving SQL ranges to substitute a raw-page prefix.
				const sqlFrames = existing ? existing.usableFrames - existing.unreadableRanges.reduce((sum, gap) => sum + gap.end - gap.start, 0) : 0;
				if (block && inventory && sqlFrames === 0) {
					if (block.readableBytes) {
						pages.set(blockId, { inventory, checksum: crc32(block.samples), readableBytes: block.readableBytes });
						cached = { blockId, block };
					}
					if (block.readableBytes || needsExtent) verified.set(blockId, inventory);
				} else if (needsExtent && inventory && existing && inventory.sampleFormat === existing.sampleFormat
					&& inventory.byteLength === existing.byteLength) {
					verified.set(blockId, { ...existing, verifiedPageExtent: { firstFiniteAudioFrame: null, rawReadableFrames: 0 } });
				}
			}
			context.progress(++completed / damaged.size, 'recovering');
		}
	}
	if (verified.size) {
		const inventories = new Map(validation.audio);
		for (const [id, inventory] of verified) inventories.set(id, inventory);
		validation = recoverAudacityProjectDatabase(database, inventories);
		for (const [id, losses] of validation.recovery.pendingPageLosses) {
			const { samples, readableBytes } = await readVerifiedPageBlock(id, pages.get(id)!);
			const counts = countAudacityNonFinitePrefixes(losses.map(loss => loss.originalFrames), [{ start: 0, bytes: samples.subarray(0, readableBytes) }]);
			addAudacityPartialBlockLosses(validation.compatibilityReport, losses, counts);
		}
		validation.recovery.pendingPageLosses.clear();
		const blocks = validation.recovery.usedPageBlocks;
		if (blocks) addAup4CompatibilityItem(validation.compatibilityReport, { code: 'RECOVERED_SQLITE_PAGE_AUDIO', severity: 'warning', disposition: 'converted',
			scope: { kind: 'project' }, data: { blocks },
			message: `Readable audio prefixes in ${blocks} damaged SQLite blocks were recovered from live database pages. Unreadable tails remain silence; the original file is unchanged.` });
	}
	context.checkCancelled();
	return { validation, readSamples };

	async function readSamples(block: Aup4ImportBlock, offset: number, frames: number): Promise<Float32Array> {
		context.checkCancelled();
		const page = pages.get(block.blockId);
		if (!page) return readRecoveredAudacitySamples(database, validation.audio, block, offset, frames);
		if (!isSafeIntegerInRange(offset, 0) || !isSafeIntegerInRange(frames, 1)
			|| frames > AUP4_IMPORT_CHUNK_FRAMES || offset + frames > block.frameCount) throw new RangeError('Invalid recovered Audacity sample range.');
		const bytes = await readVerifiedPageBlock(block.blockId, page);
		const output = new Float32Array(frames), width = bytes.sampleFormat >>> 16;
		const end = Math.min(offset + frames, bytes.readableBytes / width);
		if (end > offset) output.set(decodeAudacitySampleBlock(bytes.samples.subarray(offset * width, end * width),
			bytes.sampleFormat, { maxSamples: AUP4_IMPORT_CHUNK_FRAMES }));
		return output;
	}

	async function readVerifiedPageBlock(blockId: number, page: PageBlock): Promise<AudacityPageSamples> {
		context.checkCancelled();
		const bytes = cached?.blockId === blockId ? cached.block : await raw!.readSampleBlock(blockId);
		context.checkCancelled();
		if (!bytes || bytes.sampleFormat !== page.inventory.sampleFormat || bytes.samples.byteLength !== page.inventory.byteLength
			|| bytes.readableBytes !== page.readableBytes || crc32(bytes.samples) !== page.checksum) throw new Error('Audacity PCM changed after recovery inspection.');
		cached = { blockId, block: bytes };
		return bytes;
	}
}

function inspectPageBlock(blockId: number, block: AudacityPageSamples): RecoveredAudacityBlock | null {
	if (!block.samples.byteLength) return null;
	const width = block.sampleFormat >>> 16, usableFrames = block.samples.byteLength / width, prefix = block.readableBytes / width;
	let nonFiniteSamples = 0;
	let firstFiniteAudioFrame = prefix ? 0 : null;
	if (block.sampleFormat === 0x0004000f) {
		firstFiniteAudioFrame = null;
		const view = new DataView(block.samples.buffer, block.samples.byteOffset, block.readableBytes);
		for (let offset = 0; offset < block.readableBytes; offset += 4) {
			if (Number.isFinite(view.getFloat32(offset, true))) firstFiniteAudioFrame ??= offset / 4;
			else nonFiniteSamples++;
		}
	}
	return { blockId, sampleFormat: block.sampleFormat, byteLength: block.samples.byteLength, usableFrames, nonFiniteSamples,
		verifiedPageExtent: { firstFiniteAudioFrame, rawReadableFrames: prefix },
		unreadableRanges: prefix < usableFrames ? [{ start: prefix, end: usableFrames }] : [] };
}
