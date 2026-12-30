/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import { blobWithMimeType, normalizeBlob, type BlobLike, type StorageRecord } from './media-records.ts';
import { awaitOpfsRead, opfsInspectionUnavailable, readExistingOpfsEntry, readExistingOpfsFile } from './opfs-existing-entry.ts';
import { isNonEmptyString } from '../../foundation/scalar-admission.ts';

export type OpfsBinaryInspection = Readonly<
	{ status: 'present'; body: BlobLike }
	| { status: 'missing'; reason: 'directory' | 'file' | 'inline-blob' }
>;

export interface OpfsBinaryInspectionBackend {
	readonly preferOpfs: boolean;
	readonly storageManager?: StorageManager | null;
	readonly opfsRoot?: FileSystemDirectoryHandle | null;
	readonly opfsDirectoryName: string;
}

const throwIfAborted = createAbortGuard('Binary storage inspection was cancelled.');
/** Read existing binary custody without directory creation, worker fallback or body materialization. */
export async function inspectOpfsBinaryRecord(
	record: StorageRecord,
	backend: OpfsBinaryInspectionBackend,
	signal?: AbortSignal,
): Promise<OpfsBinaryInspection> {
	throwIfAborted(signal);
	const storage = record.storage;
	// Ordinary media and binary-cache writers publish these two layouts. Chunked
	// and unknown representations require their own owner; they prove no absence here.
	if (storage !== 'opfs' && storage !== 'indexeddb-blob') {
		throw new TypeError('Unsupported binary storage layout for inspection.');
	}
	const mimeType = record.mimeType;
	if (storage === 'indexeddb-blob') {
		const body = record.blob;
		if (body === undefined || body === null) return missing('inline-blob');
		return present(normalizeBlob(body), mimeType, signal);
	}
	const path = record.path;
	if (!isNonEmptyString(path) || path.length > 512) {
		throw new TypeError('Binary inspection requires a bounded existing OPFS path.');
	}
	if (!backend.preferOpfs) throw opfsInspectionUnavailable();
	const root = backend.opfsRoot ?? await awaitOpfsRead(() => {
		if (typeof backend.storageManager?.getDirectory !== 'function') throw opfsInspectionUnavailable();
		return backend.storageManager.getDirectory();
	}, signal);
	if (typeof root?.getDirectoryHandle !== 'function') throw opfsInspectionUnavailable();
	const directory = await readExistingOpfsEntry(
		() => root.getDirectoryHandle(backend.opfsDirectoryName, { create: false }), signal,
	);
	if (!directory) return missing('directory');
	const body = await readExistingOpfsFile(directory, path, signal);
	return body ? present(normalizeBlob(body), mimeType, signal) : missing('file');
}

function present(body: BlobLike, mimeType: unknown, signal?: AbortSignal): OpfsBinaryInspection {
	const output = blobWithMimeType(body, mimeType);
	throwIfAborted(signal);
	return Object.freeze({ status: 'present', body: output });
}

function missing(reason: 'directory' | 'file' | 'inline-blob'): OpfsBinaryInspection {
	return Object.freeze({ status: 'missing', reason });
}
