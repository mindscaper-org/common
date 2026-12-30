/* SPDX-License-Identifier: AGPL-3.0-only */

/**
 * The checksum manifest of a written Scape archive.
 *
 * The archive already carries its own manifest, written as the assets streamed
 * out. This is a different document with a different job: it is built by
 * reading the finished file back and digesting what is actually in it, so a
 * user can verify an archive later — after a copy, a transfer, or a year on a
 * disk — against something that was never merely copied from the writer's own
 * account of itself.
 *
 * That distinction is why nothing here reuses the export manifest's digests.
 * Repeating them would produce a document that agrees with the writer by
 * construction and would therefore detect nothing the writer got wrong. The
 * digests are recomputed from the archive's bytes, which is also what makes
 * this the end-to-end half of "written, then read back".
 *
 * Members are digested as they stream. A reference-scale archive member does
 * not fit in memory, and a manifest that could only be built for small archives
 * would be missing at exactly the scale it matters.
 */

import {
	compareArchiveManifests,
	createArchiveManifestFromStreams,
	type ArchiveManifest,
	type ArchiveManifestContext,
	type ArchiveManifestMember,
} from './archive-manifest.ts';
import { createDigest, digestBytes, hex } from '../media/bytes.ts';
import { SCAPE_FORMAT, SCAPE_FORMAT_VERSION, SCAPE_MANIFEST_ENTRY, SCAPE_PROJECT_ENTRY, type ScapeArchiveEntry } from '../scape/archive-envelope.ts';
import { createBlobScapeArchiveByteSource, type ScapeArchiveByteSource } from '../scape/archive-byte-source.ts';
import { withScapeArchiveByteSource, withScapeArchiveReader } from './scape-archive-reader.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';

export type ScapeArchiveWriteEvidence = Readonly<{
	readonly byteLength: number;
} & ({ readonly manifest: unknown } | { readonly sha256: string })>;

export interface ScapeArchiveManifestOptions {
	readonly signal: AbortSignal;
	readonly projectTitle?: string | null;
	readonly committed?: ScapeArchiveWriteEvidence;
}

/** Digest every member of a written archive and record what was found. */
export async function createScapeArchiveManifest(
	archive: Blob | ScapeArchiveByteSource,
	options: ScapeArchiveManifestOptions,
): Promise<ArchiveManifest> {
	const context: ArchiveManifestContext = {
		...(options.projectTitle !== undefined && { projectTitle: options.projectTitle }),
	};
	const committed = options.committed;
	if (committed && archive.size !== committed.byteLength) {
		throw new Error('The saved Scape archive changed size before checksum readback.');
	}
	if (committed && 'sha256' in committed) await verifyOpaqueCopyBytes(archive, committed.sha256, options.signal);
	const inspect = async (entries: readonly ScapeArchiveEntry[]) => {
		const expected = committed && 'manifest' in committed ? expectedCommittedMembers(committed.manifest, entries) : null;
		const observed = await createArchiveManifestFromStreams(memberStreams(entries, options.signal), context);
		if (expected) {
			const verification = compareArchiveManifests({ ...observed, members: expected }, observed);
			if (!verification.ok) throw new Error(verification.mismatches[0]?.message ?? 'The saved Scape archive changed before checksum readback.');
		}
		return observed;
	};
	return archive instanceof Blob ? withScapeArchiveReader(archive, options.signal, inspect)
		: withScapeArchiveByteSource(archive, options.signal, inspect);
}

/** An opaque archive owns its original layout and exact JSON bytes. */
async function verifyOpaqueCopyBytes(archive: Blob | ScapeArchiveByteSource, sha256: string, signal: AbortSignal): Promise<void> {
	const source = archive instanceof Blob ? createBlobScapeArchiveByteSource(archive) : archive;
	const digest = createDigest();
	for (let offset = 0; offset < source.size;) {
		const length = Math.min(source.maximumReadBytes, source.size - offset);
		digest.update(await source.read({ offset, length, signal }));
		offset += length;
	}
	signal.throwIfAborted();
	if (hex(digest.digest()) !== sha256) throw new Error('The saved Scape archive differs from the transferred copy.');
}

/** Use writer evidence to identify the destination before independently hashing its bodies. */
function expectedCommittedMembers(manifest: unknown, entries: readonly ScapeArchiveEntry[]): ArchiveManifestMember[] {
	if (!isRecord(manifest) || manifest.format !== SCAPE_FORMAT || manifest.formatVersion !== SCAPE_FORMAT_VERSION
		|| !isRecord(manifest.project) || manifest.project.entry !== SCAPE_PROJECT_ENTRY || !Array.isArray(manifest.assets)) {
		throw new Error('The saved Scape archive has no recognized writer manifest.');
	}
	const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
	const members: ArchiveManifestMember[] = [{ id: SCAPE_MANIFEST_ENTRY, path: SCAPE_MANIFEST_ENTRY,
		byteLength: manifestBytes.byteLength, sha256: digestBytes(manifestBytes) }];
	const descriptors: readonly unknown[] = [manifest.project, ...manifest.assets];
	for (const descriptor of descriptors) {
		if (!isRecord(descriptor) || typeof descriptor.entry !== 'string' || typeof descriptor.size !== 'number'
			|| !Number.isSafeInteger(descriptor.size) || descriptor.size < 0 || typeof descriptor.sha256 !== 'string') {
			throw new Error('The saved Scape archive writer manifest has an invalid member description.');
		}
		members.push({ id: descriptor.entry, path: descriptor.entry, byteLength: descriptor.size, sha256: descriptor.sha256 });
	}
	const remaining = new Map(members.map(member => [member.id, member.byteLength]));
	// This writer emits STORE entries. Check the inventory and bounds before reading any replacement body.
	for (const entry of entries) {
		const size = remaining.get(entry.filename);
		if (entry.directory || entry.encrypted || entry.compressionMethod !== 0
			|| entry.uncompressedSize !== size || entry.compressedSize !== size) {
			throw new Error(`The saved Scape archive member ${entry.filename} changed before checksum readback.`);
		}
		remaining.delete(entry.filename);
	}
	if (remaining.size || entries.length !== members.length) {
		throw new Error('The saved Scape archive member list changed before checksum readback.');
	}
	return members;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return isNonArrayObject(value);
}

async function* memberStreams(
	entries: readonly ScapeArchiveEntry[],
	signal: AbortSignal,
) {
	for (const entry of entries) {
		if (entry.directory) continue;
		const { filename } = entry;
		yield {
			id: filename,
			path: filename,
			chunks: entryChunks(entry, signal),
		};
	}
}

async function* entryChunks(
	entry: ScapeArchiveEntry,
	signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
	const pending: Uint8Array[] = [];
	let notify: (() => void) | null = null;
	let done = false;
	let failure: unknown = null;
	const writable = new WritableStream<Uint8Array>({
		write(chunk) {
			pending.push(chunk);
			notify?.();
		},
		close() { done = true; notify?.(); },
		abort(reason: unknown) { failure = reason; done = true; notify?.(); },
	});
	const reading = Promise.resolve(entry.getData!(writable, { signal }))
		.then(() => { done = true; notify?.(); }, (error: unknown) => {
			failure ??= error;
			done = true;
			notify?.();
		});
	try {
		while (true) {
			while (pending.length > 0) yield pending.shift()!;
			if (failure) throw failure;
			if (done) break;
			await new Promise<void>((resolve) => { notify = resolve; });
			notify = null;
		}
		while (pending.length > 0) yield pending.shift()!;
		if (failure) throw failure;
	} finally {
		await reading;
	}
}
