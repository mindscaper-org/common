/* SPDX-License-Identifier: AGPL-3.0-only */

import { open } from 'node:fs/promises';

interface WalCommit {
	readonly frames: number;
	readonly pages: number;
	readonly checksum: readonly [number, number];
}

interface WalScan {
	readonly header: Buffer;
	readonly pageSize: number;
	readonly commit: WalCommit;
	readonly failure: string | null;
}

/** Find the end of the last checksum-verified transaction in the copied WAL. */
export async function scanAudacityWal(path: string): Promise<WalScan> {
	const file = await open(path, 'r');
	try {
		const header = Buffer.alloc(32);
		if ((await file.read(header, 0, 32, 0)).bytesRead !== 32) throw new Error('The Audacity WAL header is incomplete.');
		const magic = header.readUInt32BE(0), pageSize = header.readUInt32BE(8), size = (await file.stat()).size;
		if (![0x377f0682, 0x377f0683].includes(magic) || header.readUInt32BE(4) !== 3007000
			|| pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1))) throw new Error('The Audacity WAL layout is invalid or incomplete.');
		const little = magic === 0x377f0682;
		let checksum = walChecksum(header.subarray(0, 24), little);
		if (!matchesChecksum(header, 24, checksum)) throw new Error('The Audacity WAL header checksum failed.');
		const frame = Buffer.alloc(pageSize + 24);
		let commit: WalCommit = { frames: 0, pages: 0, checksum };
		let failure: WalScan['failure'] = null;
		for (let offset = 32; offset < size; offset += frame.length) {
			if ((await file.read(frame, 0, frame.length, offset)).bytesRead !== frame.length) {
				failure = 'The Audacity WAL ends with an incomplete frame.';
				break;
			}
			if (frame.readUInt32BE(0) === 0 || !frame.subarray(8, 16).equals(header.subarray(16, 24))) {
				failure = 'The Audacity WAL frame identity is invalid.';
				break;
			}
			checksum = walChecksum(frame.subarray(24), little, walChecksum(frame.subarray(0, 8), little, checksum));
			if (!matchesChecksum(frame, 16, checksum)) {
				failure = 'The Audacity WAL frame checksum failed. Keep the original and its companions together.';
				break;
			}
			const pages = frame.readUInt32BE(4);
			if (pages > 0) commit = { frames: ((offset - 32) / frame.length) + 1, pages, checksum };
		}
		return { header, pageSize, commit, failure };
	} finally { await file.close(); }
}

export const AUDACITY_WAL_INDEX_HEADER_BYTES = 136;

/** Verify the current end mark and bound any checkpoint writes in the original main file. */
export function resolveAudacityWalPrefix(wal: WalScan, index: Buffer | null, recover: boolean):
Readonly<{ bytes: number; walTailOmitted?: true }> {
	const { failure } = wal;
	if (!failure) throw new Error('An Audacity WAL prefix is only needed after an incomplete scan.');
	const reject = (): never => { throw new Error(failure); };
	if (!wal.commit.frames || !index || index.length !== AUDACITY_WAL_INDEX_HEADER_BYTES
		|| !index.subarray(0, 48).equals(index.subarray(48, 96))
		|| !index.subarray(32, 40).equals(wal.header.subarray(16, 24))) return reject();
	const little = index.readUInt32LE(0) === 3007000;
	const uint32 = (offset: number) => little ? index.readUInt32LE(offset) : index.readUInt32BE(offset);
	const pageSize = little ? index.readUInt16LE(14) : index.readUInt16BE(14);
	const checksum = walChecksum(index.subarray(0, 40), little);
	if (uint32(0) !== 3007000 || index[12] !== 1 || index[13] !== (wal.header.readUInt32BE(0) & 1)
		|| (pageSize === 1 ? 65536 : pageSize) !== wal.pageSize
		|| uint32(40) !== checksum[0] || uint32(44) !== checksum[1]) return reject();
	const latest = uint32(16), copied = uint32(96), attempted = uint32(128);
	if (copied > attempted || attempted > wal.commit.frames || latest < wal.commit.frames) return reject();
	const atVerifiedCommit = latest === wal.commit.frames && uint32(20) === wal.commit.pages
		&& uint32(24) === wal.commit.checksum[0] && uint32(28) === wal.commit.checksum[1];
	const bytes = 32 + wal.commit.frames * (wal.pageSize + 24);
	// A rebuilt index can report the last valid frame as attempted even after
	// an interrupted checkpoint. Require evidence that later pages are absent.
	if (atVerifiedCommit && (attempted < latest || copied === latest)) return { bytes };
	if (recover && latest > wal.commit.frames) return { bytes, walTailOmitted: true };
	return reject();
}

function walChecksum(bytes: Buffer, little: boolean, [first, second]: readonly [number, number] = [0, 0]): [number, number] {
	for (let offset = 0; offset < bytes.length; offset += 8) {
		first = (first + (little ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset)) + second) >>> 0;
		second = (second + (little ? bytes.readUInt32LE(offset + 4) : bytes.readUInt32BE(offset + 4)) + first) >>> 0;
	}
	return [first, second];
}

function matchesChecksum(bytes: Buffer, offset: number, [first, second]: readonly [number, number]): boolean {
	return first === bytes.readUInt32BE(offset) && second === bytes.readUInt32BE(offset + 4);
}
