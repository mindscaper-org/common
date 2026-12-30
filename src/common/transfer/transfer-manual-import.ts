/* SPDX-License-Identifier: AGPL-3.0-only */

/**
 * Manual fallback pairing for product-native Scape archives and their optional
 * conversion-report sidecars. File handles are bounded up front, sidecars are
 * read only beside their matching archive, and only one archive payload is
 * resident at a time.
 */

import type * as Bundle from './project-transfer-bundle.ts';
import {
	archiveFileNameForCrossProductHandoffReportSidecar,
	crossProductHandoffArchiveDigest,
	CROSS_PRODUCT_HANDOFF_REPORT_SIDECAR_MAX_BYTES,
	decodeCrossProductHandoffReportSidecarFile,
	readCrossProductHandoffReportSidecarArchiveIdentity,
} from './cross-product-handoff-report-sidecar.ts';
import {
	requireTransferRuntime,
	transferArchiveTitle,
	type TransferRuntime,
} from './transfer-archive-stream.ts';
import { manualTransferReadFailure, TransferManualImportRefusalError } from './transfer-manual-refusal.ts';
import { confirmFileSizeWarning, type FileSizeWarningConfirmation } from '../editor/controller/shared/file-size-warning.ts';
import { raceAbortableRead } from '../foundation/abort-race.ts';
import { isObjectValue } from '../foundation/object-value.ts';

const DEFAULT_MAXIMUM_ENTRIES = 512;
const DEFAULT_MAXIMUM_ENTRY_BYTES = 512 * 1024 * 1024;
const MAXIMUM_ADMITTED_ENTRY_BYTES = Number.MAX_SAFE_INTEGER;
const PROJECT_FILE_NAME_PATTERN = /\.(?:sscape|fscape|liscape|scape)$/iu;
const DUPLICATE_SIDECAR_NAME_PATTERN = /^(.*)\.conversion-report (\([1-9]\d*\))\.json$/iu;
const DUPLICATE_ARCHIVE_NAME_PATTERN = / \([1-9]\d*\)(\.(?:sscape|fscape|liscape|scape))$/iu;

export interface TransferArchiveSource {
	readonly name: string;
	/** Browser `File.size`, retained so bounds are checked before arrayBuffer(). */
	readonly byteLength: number;
	read(): Promise<Uint8Array>;
}

export interface ImportTransferArchiveFilesOptions {
	readonly confirmFileSizeWarning?: FileSizeWarningConfirmation;
	readonly runtime: TransferRuntime;
	readonly store: Bundle.ProjectTransferImportStore;
	readonly files: Iterable<TransferArchiveSource>;
	readonly maximumEntries?: number;
	readonly maximumEntryBytes?: number;
	readonly signal?: AbortSignal;
	readonly onProgress?: (progress: Bundle.ProjectTransferProgress) => void;
}

/** Import archives sequentially after pairing their conversion reports by download name. */
export async function importTransferArchiveFiles(
	options: ImportTransferArchiveFilesOptions,
): Promise<Bundle.ProjectTransferImportResult> {
	const { runtime, store } = requireTransferRuntime(options, 'importing transfer archives');
	const maximumEntries = manualMaximumEntries(options.maximumEntries);
	const maximumEntryBytes = manualMaximumEntryBytes(options.maximumEntryBytes);

	async function* entries(): AsyncGenerator<unknown, void> {
		const selected = admitManualFiles(options.files, maximumEntries, options.confirmFileSizeWarning ? Number.MAX_SAFE_INTEGER : maximumEntryBytes);
		const confirmed = new Set<string>();
		const confirmArchiveRead = async (archive: TransferArchiveSource): Promise<void> => {
			options.signal?.throwIfAborted();
			if (confirmed.has(archive.name)) return;
			await confirmFileSizeWarning(archive.byteLength, maximumEntryBytes, archive.name, options);
			confirmed.add(archive.name);
		};
		const sidecars = await pairManualSidecars(selected, confirmArchiveRead, options.signal);
		for (const source of selected.archives) {
			await confirmArchiveRead(source);
			const title = transferArchiveTitle(source.name);
			const bytes = await readManualFile(source, 'archive', options.signal);
			if (typeof bytes === 'string') {
				yield manualTransferReadFailure(title, bytes);
				continue;
			}
			const sidecarSource = sidecars.get(source.name);
			let conversionReportSidecar = null;
			if (sidecarSource !== undefined) {
				const sidecarBytes = await readManualFile(
					sidecarSource, 'conversion report sidecar', options.signal,
				);
				if (typeof sidecarBytes === 'string') {
					yield manualTransferReadFailure(title, sidecarBytes);
					continue;
				}
				try {
					conversionReportSidecar = decodeCrossProductHandoffReportSidecarFile(
						sidecarBytes, bytes,
					);
				} catch (error) {
					throw new TransferManualImportRefusalError('malformed-entry',
						`Conversion report sidecar ${sidecarSource.name} does not match its archive: ${describe(error)}`);
				}
			}
			yield {
				projectId: conversionReportSidecar?.entryId,
				title,
				bytes,
				conversionReportSidecar,
			};
		}
	}
	return runtime.importBundle({
		store,
		importProject: runtime.importProject,
		inspectProject: runtime.inspectProject,
		entries: entries(),
		maximumEntries,
		maximumEntryBytes: options.confirmFileSizeWarning ? Number.MAX_SAFE_INTEGER : maximumEntryBytes,
		confirmFileSizeWarning: options.confirmFileSizeWarning,
		signal: options.signal,
		onProgress: options.onProgress,
	});
}

function admitManualFiles(
	files: Iterable<TransferArchiveSource>,
	maximumEntries: number,
	maximumEntryBytes: number,
): Readonly<{
	archives: readonly TransferArchiveSource[];
	sidecars: readonly TransferArchiveSource[];
}> {
	if (!isObjectValue(files)
		|| typeof (files as Iterable<unknown>)[Symbol.iterator] !== 'function') {
		throw new TypeError('Importing transfer archives needs an iterable of files.');
	}
	const archives: TransferArchiveSource[] = [];
	const sidecars: TransferArchiveSource[] = [];
	const names = new Set<string>();
	for (const source of files) {
		// A File-like object can expose accessors rather than inert fields. Capture
		// its admitted identity once so an awaited read cannot change the name or
		// declared length between admission and verification.
		const admitted = snapshotManualFile(source);
		if (!admitted) {
			throw new TransferManualImportRefusalError('malformed-entry',
				'Every manual transfer file needs a bounded name, exact byteLength, and read() function.');
		}
		if (names.has(admitted.name)) {
			throw new TransferManualImportRefusalError('malformed-entry',
				`Manual transfer file ${admitted.name} was selected twice.`);
		}
		names.add(admitted.name);
		if (manualSidecarArchiveName(admitted.name) !== null) {
			if (admitted.byteLength > CROSS_PRODUCT_HANDOFF_REPORT_SIDECAR_MAX_BYTES) {
				throw new TransferManualImportRefusalError('entry-too-large',
					`Conversion report sidecar ${admitted.name} is ${admitted.byteLength} bytes, over the`
						+ ` ${CROSS_PRODUCT_HANDOFF_REPORT_SIDECAR_MAX_BYTES} byte limit.`);
			}
			sidecars.push(admitted);
		} else if (PROJECT_FILE_NAME_PATTERN.test(admitted.name)) {
			if (admitted.byteLength > maximumEntryBytes) {
				throw new TransferManualImportRefusalError('entry-too-large',
					`Manual archive ${admitted.name} is ${admitted.byteLength} bytes, over the`
						+ ` ${maximumEntryBytes} byte limit.`);
			}
			archives.push(admitted);
		} else throw new TransferManualImportRefusalError('malformed-entry',
			`Manual transfer file ${admitted.name} is not a project archive or conversion report sidecar.`);
		if (archives.length > maximumEntries || sidecars.length > maximumEntries) {
			throw new TransferManualImportRefusalError('entry-limit',
				`A manual transfer admits at most ${maximumEntries} archives and matching sidecars.`);
		}
	}
	return Object.freeze({
		archives: Object.freeze(archives),
		sidecars: Object.freeze(sidecars),
	});
}

function snapshotManualFile(source: unknown): TransferArchiveSource | null {
	if (!source || typeof source !== 'object') return null;
	let name: unknown;
	let byteLength: unknown;
	let read: unknown;
	try {
		({ name, byteLength, read } = source as Record<string, unknown>);
	} catch {
		return null;
	}
	if (typeof name !== 'string' || !name || name.length > 512 || typeof read !== 'function'
		|| typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength < 0) return null;
	return Object.freeze({
		name,
		byteLength,
		read: () => (read as () => Promise<Uint8Array>).call(source),
	});
}

function manualSidecarArchiveName(fileName: string): string | null {
	const canonicalName = archiveFileNameForCrossProductHandoffReportSidecar(fileName);
	if (canonicalName !== null) return canonicalName;
	const duplicate = fileName.match(DUPLICATE_SIDECAR_NAME_PATTERN);
	if (!duplicate || !PROJECT_FILE_NAME_PATTERN.test(duplicate[1])) return null;
	const [, archiveName, counter] = duplicate;
	return archiveName.replace(PROJECT_FILE_NAME_PATTERN, (extension) => ` ${counter}${extension}`);
}

async function pairManualSidecars(selected: Readonly<{
	archives: readonly TransferArchiveSource[];
	sidecars: readonly TransferArchiveSource[];
}>, confirmArchiveRead: (archive: TransferArchiveSource) => Promise<void>, signal?: AbortSignal): Promise<ReadonlyMap<string, TransferArchiveSource>> {
	const sidecars = new Map<string, TransferArchiveSource>();
	const archiveNames = new Set(selected.archives.map(({ name }) => name));
	const unmatched: { source: TransferArchiveSource; archiveName: string }[] = [];
	function assign(archiveName: string, source: TransferArchiveSource): void {
		if (sidecars.has(archiveName)) {
			throw new TransferManualImportRefusalError('malformed-entry',
				`Two conversion report companions were selected for archive ${archiveName}.`);
		}
		sidecars.set(archiveName, source);
	}
	for (const source of selected.sidecars) {
		const archiveName = manualSidecarArchiveName(source.name);
		if (archiveName === null) throw noMatchingArchive(source);
		if (archiveNames.has(archiveName)) assign(archiveName, source);
		else unmatched.push({ source, archiveName });
	}
	const unresolved = unmatched.map(({ source, archiveName }) => {
		const baseName = archiveName.replace(DUPLICATE_ARCHIVE_NAME_PATTERN, '$1');
		const candidates = selected.archives.filter(({ name }) => {
			if (sidecars.has(name)) return false;
			const archiveBaseName = name.replace(DUPLICATE_ARCHIVE_NAME_PATTERN, '$1');
			return name === baseName || archiveBaseName === archiveName || archiveBaseName === baseName;
		});
		if (candidates.length === 0) throw noMatchingArchive(source);
		return { source, candidates };
	});
	const digests = new Map<string, string>();
	for (const { source, candidates } of unresolved) {
		const archive = candidates.length === 1 ? candidates[0]! : await verifyUniqueArchive(
			source, candidates, digests, confirmArchiveRead, signal,
		);
		assign(archive.name, source);
	}
	return sidecars;
}

async function verifyUniqueArchive(
	source: TransferArchiveSource,
	candidates: readonly TransferArchiveSource[],
	digests: Map<string, string>,
	confirmArchiveRead: (archive: TransferArchiveSource) => Promise<void>,
	signal?: AbortSignal,
): Promise<TransferArchiveSource> {
	const encoded = await readManualFile(source, 'conversion report sidecar', signal);
	if (typeof encoded === 'string') throw new TransferManualImportRefusalError('malformed-entry', encoded);
	let identity: ReturnType<typeof readCrossProductHandoffReportSidecarArchiveIdentity>;
	try { identity = readCrossProductHandoffReportSidecarArchiveIdentity(encoded); }
	catch (error) {
		throw new TransferManualImportRefusalError('malformed-entry',
			`Conversion report sidecar ${source.name} could not be matched: ${describe(error)}`);
	}
	let match: TransferArchiveSource | undefined;
	for (const archive of candidates) {
		if (archive.byteLength !== identity.archiveByteLength) continue;
		let digest = digests.get(archive.name);
		if (digest === undefined) {
			await confirmArchiveRead(archive);
			const bytes = await readManualFile(archive, 'archive', signal);
			if (typeof bytes === 'string') throw new TransferManualImportRefusalError('malformed-entry', bytes);
			digest = crossProductHandoffArchiveDigest(bytes);
			digests.set(archive.name, digest);
		}
		if (digest !== identity.archiveSha256) continue;
		if (match !== undefined) {
			throw new TransferManualImportRefusalError('malformed-entry',
				`Conversion report sidecar ${source.name} matches more than one selected archive. Select one copy.`);
		}
		match = archive;
	}
	if (match === undefined) throw noMatchingArchive(source);
	return match;
}

function noMatchingArchive(sidecar: TransferArchiveSource): TransferManualImportRefusalError {
	return new TransferManualImportRefusalError('malformed-entry',
		`Conversion report sidecar ${sidecar.name} has no matching selected archive.`);
}

async function readManualFile(
	source: TransferArchiveSource,
	label: string,
	signal: AbortSignal | undefined,
): Promise<Uint8Array | string> {
	let bytes: unknown;
	try {
		signal?.throwIfAborted();
		bytes = await raceAbortableRead(() => source.read(), signal, 'immediate');
		signal?.throwIfAborted();
	} catch (error) {
		if (signal?.aborted) throw error;
		return `Manual ${label} ${source.name} could not be read: ${describe(error)}`;
	}
	if (!(bytes instanceof Uint8Array)) {
		throw new TransferManualImportRefusalError('malformed-entry',
			`Manual ${label} ${source.name} did not provide Uint8Array bytes.`);
	}
	if (bytes.byteLength !== source.byteLength) {
		throw new TransferManualImportRefusalError('malformed-entry',
			`Manual ${label} ${source.name} declared ${source.byteLength} bytes but read ${bytes.byteLength}.`);
	}
	return bytes;
}

function manualMaximumEntries(value: unknown): number {
	if (value === undefined) return DEFAULT_MAXIMUM_ENTRIES;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1
		|| value > DEFAULT_MAXIMUM_ENTRIES) {
		throw new TransferManualImportRefusalError('invalid-bound',
			`A manual transfer entry limit must be in [1, ${DEFAULT_MAXIMUM_ENTRIES}].`);
	}
	return value;
}

function manualMaximumEntryBytes(value: unknown): number {
	if (value === undefined) return DEFAULT_MAXIMUM_ENTRY_BYTES;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1
		|| value > MAXIMUM_ADMITTED_ENTRY_BYTES) {
		throw new TransferManualImportRefusalError('invalid-bound',
			`A manual transfer byte limit must be in [1, ${MAXIMUM_ADMITTED_ENTRY_BYTES}].`);
	}
	return value;
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message || error.name : String(error);
}
