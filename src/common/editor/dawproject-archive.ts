/* SPDX-License-Identifier: AGPL-3.0-only */

import { withFormatFileParserFailure, withFormatFileParserFailureAsync } from './format-file-parser-failure.ts';
import { decodeBomMarkedUtf16 } from './bom-marked-text.ts';

import {
	BlobReader,
	BlobWriter,
	ERR_INVALID_COMPRESSED_DATA,
	ERR_INVALID_CRC32,
	ERR_INVALID_UNCOMPRESSED_SIZE,
	TextReader,
	ZipReader,
	ZipWriter,
} from '@zip.js/zip.js/index-native.js';

import {
	DAWPROJECT_METADATA_ENTRY,
	DAWPROJECT_MIME_TYPE,
	DAWPROJECT_PROJECT_ENTRY,
	type DawprojectMetadataIssue,
	normalizeEntryPath,
} from './dawproject-format.ts';
import { createArchiveMediaReader } from './archive-media-reader.ts';
import type { BlobLike } from './storage/media-records.ts';
import { memoryFallbackReason } from './storage/status.ts';
import { DAWPROJECT_XML_LIMITS } from './dawproject-xml.ts';
import { confirmFileSizeWarning, type FileSizeWarningConfirmation } from './controller/shared/file-size-warning.ts';

/**
 * The ZIP container around a DAWproject.
 *
 * The reference implementation writes `metadata.xml`, then `project.xml`, then
 * the embedded files, with plain deflate throughout. Media here is stored
 * rather than deflated: float PCM does not compress, and a reader that has to
 * inflate a gigabyte of WAV to reach a two-kilobyte project file is a reader
 * that opens slowly for nothing.
 *
 * Reading is bounded the same way the Scape reader is: an entry count cap, a
 * per-entry size cap checked against the central directory before any bytes
 * are inflated, and only the entries the project references are ever read.
 */

export type DawprojectArchiveFile = Readonly<{
	path: string;
} & (
	| { blob: BlobLike; stream?: never }
	| { blob?: never; stream: ReadableStream<Uint8Array> }
)>;

export interface DawprojectArchiveInput {
	readonly projectXml: string;
	readonly metadataXml: string;
	readonly files: Iterable<DawprojectArchiveFile> | AsyncIterable<DawprojectArchiveFile>;
}

export interface DawprojectArchiveOptions {
	readonly signal?: AbortSignal;
}

export interface DawprojectArchiveReadOptions extends DawprojectArchiveOptions {
	readonly confirmFileSizeWarning?: FileSizeWarningConfirmation;
	readonly maximumEntries?: number;
	readonly maximumEntryBytes?: number;
	readonly temporaryDirectory?: FileSystemDirectoryHandle;
	/** Report unavailable metadata while retaining the required project document. */
	readonly onMetadataIssue?: (issue: DawprojectMetadataIssue) => void;
}

interface DawprojectEntryReadOptions {
	/** The caller owns memory admission, including downstream decoding costs. */
	readonly admitMemoryFallback?: (uncompressedBytes: number) => void | Promise<void>;
	/** Treat a member with a failed ZIP integrity check as unavailable. */
	readonly onDamagedPayload?: () => void;
}

export interface DawprojectArchive {
	readonly xmlMaximumBytes: number;
	readonly projectXml: string;
	readonly metadataXml: string | null;
	readonly entryNames: readonly string[];
	/** Verified bytes, or null when the entry is missing or the caller accepts its loss. */
	readEntry(path: string, options?: DawprojectEntryReadOptions): Promise<Blob | null>;
	entrySize(path: string): number | null;
	releaseEntry(path: string): Promise<void>;
	close(): Promise<void>;
}

export const DAWPROJECT_ARCHIVE_LIMITS = Object.freeze({
	maximumEntries: 10_000,
	maximumEntryBytes: 4 * 1024 * 1024 * 1024,
});

interface ArchiveEntry {
	readonly filename: string;
	readonly directory: boolean;
	readonly encrypted: boolean;
	readonly uncompressedSize: number;
	getData?<Value>(writer: BlobWriter | WritableStream<Uint8Array>, options?: Readonly<{ signal?: AbortSignal; checkSignature?: boolean }>): Promise<Value>;
}

export async function writeDawprojectArchive(
	input: DawprojectArchiveInput,
	options: DawprojectArchiveOptions = {},
): Promise<Blob> {
	const result = await writeArchive(input, new BlobWriter(DAWPROJECT_MIME_TYPE), options);
	if (!(result instanceof Blob)) throw new TypeError('The DAWproject archive writer did not produce a Blob.');
	return result;
}

/** Write media as it is produced, without retaining the completed archive in memory. */
export async function writeDawprojectArchiveToStream(
	input: DawprojectArchiveInput,
	writable: WritableStream<Uint8Array>,
	options: DawprojectArchiveOptions = {},
): Promise<void> {
	await writeArchive(input, writable, options);
}

async function writeArchive(
	input: DawprojectArchiveInput,
	destination: BlobWriter | WritableStream<Uint8Array>,
	options: DawprojectArchiveOptions,
): Promise<unknown> {
	if (typeof input?.projectXml !== 'string' || !input.projectXml) {
		throw new TypeError('A DAWproject archive requires project.xml text.');
	}
	const signal = options.signal;
	throwIfAborted(signal);
	const seen = new Set<string>([DAWPROJECT_PROJECT_ENTRY, DAWPROJECT_METADATA_ENTRY]);
	const writer = new ZipWriter(destination);
	try {
		await writer.add(DAWPROJECT_METADATA_ENTRY, new TextReader(input.metadataXml || ''), { signal });
		await writer.add(DAWPROJECT_PROJECT_ENTRY, new TextReader(input.projectXml), { signal });
		for await (const file of input.files) {
			throwIfAborted(signal);
			const path = normalizeEntryPath(file.path);
			if (!path || path.endsWith('/') || path.split('/').includes('..')) {
				throw new RangeError(`Unsupported DAWproject entry path: ${file.path}.`);
			}
			if (seen.has(path)) throw new RangeError(`Duplicate DAWproject entry path: ${path}.`);
			seen.add(path);
			await writer.add(path, file.blob
				? createArchiveMediaReader(file.blob, signal)
				: file.stream, { level: 0, signal });
		}
	} catch (error) {
		await writer.close().catch(() => undefined);
		throw error;
	}
	const blob = await writer.close(undefined, { zip64: true });
	throwIfAborted(signal);
	return blob;
}

async function readDawprojectArchiveInput(
	input: Blob,
	options: DawprojectArchiveReadOptions = {},
): Promise<DawprojectArchive> {
	if (!(input instanceof Blob)) throw new TypeError('A DAWproject Blob is required.');
	const signal = options.signal;
	const maximumEntries = options.maximumEntries ?? DAWPROJECT_ARCHIVE_LIMITS.maximumEntries;
	const maximumEntryBytes = options.maximumEntryBytes ?? DAWPROJECT_ARCHIVE_LIMITS.maximumEntryBytes;
	const temporaryDirectory = options.temporaryDirectory;
	throwIfAborted(signal);
	const reader = new ZipReader(new BlobReader(input));
	let entries: ArchiveEntry[];
	try {
		entries = (await reader.getEntries()) as ArchiveEntry[];
	} catch (error) {
		await reader.close().catch(() => undefined);
		throw new Error('The file is not a readable DAWproject ZIP archive.', { cause: error });
	}
	try {
		throwIfAborted(signal);
		if (entries.length > maximumEntries) {
			throw new RangeError(`The DAWproject archive holds more than ${String(maximumEntries)} entries.`);
		}
		const byPath = new Map<string, ArchiveEntry>();
		const byLowerPath = new Map<string, ArchiveEntry | null>();
		for (const entry of entries) {
			if (entry.directory) continue;
			const path = normalizeEntryPath(entry.filename);
			if (byPath.has(path)) throw new Error(`Duplicate DAWproject entry path: ${path}.`);
			byPath.set(path, entry);
			const lower = path.toLowerCase();
			byLowerPath.set(lower, byLowerPath.has(lower) ? null : entry);
		}
		const find = (path: string): ArchiveEntry | null | undefined => {
			const normalized = normalizeEntryPath(path);
			return byPath.get(normalized) ?? byLowerPath.get(normalized.toLowerCase());
		};
		let xmlMaximumBytes = DAWPROJECT_XML_LIMITS.maximumBytes;
		const readText = async (path: string, required: boolean, onMetadataIssue?: DawprojectArchiveReadOptions['onMetadataIssue']): Promise<string | null> => {
			const entry = find(path);
			if (entry === null) {
				if (!onMetadataIssue) throw new Error(`Ambiguous DAWproject entry path: ${path}.`);
				onMetadataIssue('ambiguous');
				return null;
			}
			if (!entry) {
				if (required) throw new Error(`The DAWproject archive has no ${path} entry.`);
				return null;
			}
			xmlMaximumBytes = Math.max(xmlMaximumBytes, await confirmFileSizeWarning(entry.uncompressedSize,
				DAWPROJECT_XML_LIMITS.maximumBytes, path, { confirmFileSizeWarning: options.confirmFileSizeWarning, signal }));
			if (!entry.getData) throw new Error(`${path} cannot be read from the archive.`);
			const blob = await entry.getData<Blob>(new BlobWriter(), { signal, checkSignature: true }).catch(error => {
				throwIfAborted(signal);
				return discardDamagedPayload(entry, error, onMetadataIssue && (() => { onMetadataIssue('integrity'); }));
			});
			if (!blob) return null;
			const bytes = await blob.arrayBuffer();
			throwIfAborted(signal);
			try {
				return stripByteOrderMark(decodeBomMarkedUtf16(bytes) ?? new TextDecoder('utf-8', { fatal: true }).decode(bytes));
			} catch (error) {
				if (!onMetadataIssue || !(error instanceof TypeError)) throw error;
				onMetadataIssue('encoding');
				return null;
			}
		};
		const projectXml = await readText(DAWPROJECT_PROJECT_ENTRY, true);
		const metadataXml = await readText(DAWPROJECT_METADATA_ENTRY, false, options.onMetadataIssue);
		let closed = false;
		const temporaryNames = new Map<string, Set<string>>();
		const assertReadable = (): void => {
			throwIfAborted(signal);
			if (closed) throw new Error('The DAWproject archive is closed.');
		};
		const rememberTemporary = (key: string, name: string): void => {
			if (!temporaryNames.has(key)) temporaryNames.set(key, new Set());
			temporaryNames.get(key)!.add(name);
		};
		const removeTemporary = async (path: string): Promise<void> => {
			const key = normalizeEntryPath(find(path)?.filename ?? path);
			const names = temporaryNames.get(key);
			if (!names || !temporaryDirectory) return;
			await Promise.all([...names].map(async name => {
				await removeTemporaryFile(temporaryDirectory, name);
				names.delete(name);
			}));
			if (!names.size) temporaryNames.delete(key);
		};
		return Object.freeze({
			xmlMaximumBytes,
			projectXml: projectXml ?? '',
			metadataXml,
			entryNames: Object.freeze([...byPath.keys()]),
			entrySize: (path: string) => withFormatFileParserFailure('dawproject', 'ARCHIVE', () => find(path)?.uncompressedSize ?? null),
			async readEntry(path: string, entryOptions: DawprojectEntryReadOptions = {}): Promise<Blob | null> {
				return withFormatFileParserFailureAsync('dawproject', 'ARCHIVE', async () => {
					assertReadable();
					const entry = find(path);
					if (entry === null) throw new Error(`Ambiguous DAWproject entry path: ${path}.`);
					const inflate = entry?.getData?.bind(entry);
					if (!entry || !inflate) return null;
					await confirmFileSizeWarning(entry.uncompressedSize, maximumEntryBytes, path,
						{ confirmFileSizeWarning: options.confirmFileSizeWarning, signal });
					assertReadable();
					const inflateOptions = { signal, checkSignature: true };
					if (temporaryDirectory) {
						const name = crypto.randomUUID();
						const key = normalizeEntryPath(entry.filename);
						let created = false;
						let storageRefused = false;
						let destinationFailed = false;
						// Archive read errors can have the same names as destination errors.
						const temporaryIo = async <Value>(action: () => Promise<Value>): Promise<Value> => {
							try { return await action(); }
							catch (error) {
								destinationFailed = true;
								storageRefused = Boolean(memoryFallbackReason(error)) || isMissingTemporaryFile(error);
								throw error;
							}
						};
						try {
							const handle = await temporaryIo(() => temporaryDirectory.getFileHandle(name, { create: true }));
							created = true;
							assertReadable();
							if (typeof handle.createWritable !== 'function') {
								storageRefused = true;
								throw new TypeError('DAWproject temporary storage cannot open a writable stream.');
							}
							const writable = await temporaryIo(() => handle.createWritable());
							await inflateToTemporaryWriter(writable, stream => inflate(stream, inflateOptions), temporaryIo);
							assertReadable();
							const file = await temporaryIo(() => handle.getFile());
							assertReadable();
							if (file.size !== entry.uncompressedSize) {
								storageRefused = true;
								throw new Error('DAWproject temporary media has an inexact size.');
							}
							rememberTemporary(key, name);
							return file;
						} catch (error) {
							if (created) {
								try { await removeTemporaryFile(temporaryDirectory, name); }
								catch (cleanupError) {
									rememberTemporary(key, name);
									throw new AggregateError([error, cleanupError], 'DAWproject staging and temporary cleanup both failed.', { cause: cleanupError });
								}
							}
							assertReadable();
							if (!destinationFailed && !storageRefused) return discardDamagedPayload(entry, error, entryOptions.onDamagedPayload);
							if (!storageRefused || !entryOptions.admitMemoryFallback) throw error;
							await entryOptions.admitMemoryFallback(entry.uncompressedSize);
						}
					}
					assertReadable();
					const blob = await inflate<Blob>(new BlobWriter(), inflateOptions).catch(error => {
						assertReadable();
						return discardDamagedPayload(entry, error, entryOptions.onDamagedPayload);
					});
					assertReadable();
					return blob;
				});
			},
			releaseEntry: removeTemporary,
			async close(): Promise<void> {
				if (closed) return;
				closed = true;
				const results = await Promise.allSettled([reader.close(), ...[...temporaryNames.keys()].map(removeTemporary)]);
				const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
				if (errors.length) throw new AggregateError(errors, 'DAWproject archive cleanup failed.');
			},
		});
	} catch (error) {
		await reader.close().catch(() => undefined);
		throw error;
	}
}

function discardDamagedPayload(entry: ArchiveEntry, error: unknown, notify: (() => void) | undefined): null {
	if (!notify || entry.encrypted || !(error instanceof Error) || (error.message !== ERR_INVALID_CRC32
		&& error.message !== ERR_INVALID_UNCOMPRESSED_SIZE && error.message !== ERR_INVALID_COMPRESSED_DATA)) throw error;
	notify();
	return null;
}

/** Identify destination write and close refusals without classifying ZIP input errors. */
async function inflateToTemporaryWriter(
	writable: WritableStream<Uint8Array>,
	inflate: (destination: WritableStream<Uint8Array>) => Promise<unknown>,
	temporaryIo: <Value>(action: () => Promise<Value>) => Promise<Value>,
): Promise<void> {
	const writer = writable.getWriter();
	try {
		await inflate(new WritableStream<Uint8Array>({
			write: chunk => temporaryIo(() => writer.write(chunk)),
			close: () => temporaryIo(() => writer.close()),
			abort: reason => writer.abort(reason),
		}));
	} catch (error) {
		await writer.abort(error).catch(() => undefined);
		throw error;
	} finally {
		writer.releaseLock();
	}
}

function isMissingTemporaryFile(error: unknown): boolean {
	return error instanceof DOMException && error.name === 'NotFoundError';
}

async function removeTemporaryFile(directory: FileSystemDirectoryHandle, name: string): Promise<void> {
	const remove = async (): Promise<void> => {
		try { await directory.removeEntry(name); }
		catch (error) { if (!isMissingTemporaryFile(error)) throw error; }
	};
	try { await remove(); }
	catch (error) {
		if (!memoryFallbackReason(error)) throw error;
		await remove();
	}
}

function stripByteOrderMark(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) {
		throw signal.reason instanceof Error ? signal.reason : new DOMException('The DAWproject operation was aborted.', 'AbortError');
	}
}

export function readDawprojectArchive(...args: Parameters<typeof readDawprojectArchiveInput>): Promise<DawprojectArchive> {
	return withFormatFileParserFailureAsync('dawproject', 'ARCHIVE', () => readDawprojectArchiveInput(...args));
}
