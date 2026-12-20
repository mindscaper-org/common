/* SPDX-License-Identifier: AGPL-3.0-only */

import { SCAPE_MIME_TYPE } from '../../../../scape-project-format.ts';
import { isUnboundInterchangeAudioSource } from '../../../../audio-media-kind.ts';
import type { ProjectFileExtension } from '../../../../../project-file-extensions.ts';
import { createLocalizedError } from '../../../../../i18n/presentation-message.ts';
import type { ScapeArchiveByteSource } from '../../../../../scape/archive-byte-source.ts';
import { awaitScapeReadOperation } from '../../../../../scape/abort.ts';
import { recordScapeArchiveManifest, verifyCommittedScapeArchive, type ScapeArchiveFileReadback } from '../scape/scape-archive-manifest-action.ts';
import type {
	NativePreparedSave,
	NativeProjectDocument,
	NativeProjectFileService,
	NativeProjectFileType,
	NativeProjectServiceRuntime,
	NativeSavedFile,
	NativeScapeManifest,
	SaveScapeOptions,
	ScapeExportResult,
} from '../../native-project-types.ts';

// A save picker offers the suffix this product writes and nothing else; the
// four accepted suffixes matter when opening, not when naming a new file.
const SCAPE_FILE_TYPES_BY_EXTENSION = new Map<string, readonly NativeProjectFileType[]>();

function scapeFileTypes(extension: ProjectFileExtension): readonly NativeProjectFileType[] {
	const cached = SCAPE_FILE_TYPES_BY_EXTENSION.get(extension);
	if (cached) return cached;
	const types = Object.freeze([Object.freeze({
		description: 'Scape project',
		accept: Object.freeze({
			[SCAPE_MIME_TYPE]: Object.freeze([extension]),
		}),
	})]);
	SCAPE_FILE_TYPES_BY_EXTENSION.set(extension, types);
	return types;
}

/**
 * Name the archive for the product that is saving it and open its destination.
 * Both the exporting and the unchanged-copy save start here, so the picker and
 * the suggested name can never disagree about which suffix is being written.
 */
export async function beginNativeScapeSave(
	runtime: Pick<NativeProjectServiceRuntime,
	'ensureProjectFileName' | 'fileService' | 'projectFileExtension' | 'scapeMimeType'>,
	request: Readonly<{
		fallbackFileName: unknown;
		options: SaveScapeOptions;
		signal: AbortSignal;
		projectCopySourceId?: string;
	}>,
): Promise<Readonly<{ fileName: string; prepared: NativePreparedSave }>> {
	const extension = runtime.projectFileExtension;
	const fileName = runtime.ensureProjectFileName(
		request.options.fileName || request.fallbackFileName, extension,
	);
	const copySourceId = request.projectCopySourceId;
	const prepared = await runtime.fileService.prepareSave({
		purpose: copySourceId ? 'project-copy' : 'project',
		...(copySourceId ? { projectCopySourceId: copySourceId } : {}),
		suggestedName: fileName,
		mimeType: runtime.scapeMimeType,
		target: copySourceId ? undefined : request.options.saveTarget,
		types: scapeFileTypes(extension),
		useFileSystemAccess: request.options.useFileSystemAccess !== false,
		signal: request.signal,
	});
	return { fileName, prepared };
}

/** Restore verified timeline media before admitting a destination or staging bytes. */
export async function beginNativeScapeExport(
	runtime: Pick<NativeProjectServiceRuntime,
		'copy' | 'ensureProjectFileName' | 'fileService' | 'getProject' | 'hasMissingTimelineSources'
		| 'projectFileExtension' | 'recoverOfflineTimelineSources' | 'scapeMimeType'>,
	request: Readonly<{
		project: NativeProjectDocument;
		options: SaveScapeOptions;
		signal: AbortSignal;
		assertCurrent: () => void;
	}>,
): Promise<Readonly<{ fileName: string; prepared: NativePreparedSave }>> {
	const { project, options, signal } = request;
	if (runtime.hasMissingTimelineSources(project)) {
		try {
			if (runtime.getProject()?.id === project.id && runtime.recoverOfflineTimelineSources) {
				await runtime.recoverOfflineTimelineSources(signal, new Set(project.clips.map(clip => clip.sourceId)));
				request.assertCurrent();
			}
			const excludedSourceIds = new Set(project.sources.filter(isUnboundInterchangeAudioSource).map(source => source.id));
			if (runtime.hasMissingTimelineSources(project, { excludedSourceIds })) {
				throw createLocalizedError(Error, runtime.copy, 'missingSourcesPreventSave');
			}
		} catch (error) {
			try {
				if (runtime.fileService.isDesktop && options.saveTarget) await runtime.fileService.releaseSaveTarget?.(options.saveTarget);
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], 'The Scape save and target release both failed.', { cause: cleanupError });
			}
			throw error;
		}
	}
	return beginNativeScapeSave(runtime, { fallbackFileName: project.title, options, signal });
}

/** Abandon a destination when a save can no longer proceed. */
export async function abortNativeScapeSave(prepared: NativePreparedSave, error: unknown): Promise<never> {
	if (prepared.mode === 'stream') {
		try { await prepared.abort(error); }
		catch (cleanupError) {
			throw new AggregateError([error, cleanupError], 'The Scape save and destination cleanup both failed.', { cause: cleanupError });
		}
	}
	throw error;
}

export async function publishNativeScape(
	runtime: Pick<
		NativeProjectServiceRuntime,
		'exportScapeProject' | 'fileService' | 'lifetime' | 'publishDocumentSnapshot' | 'scapeMimeType' | 'state' | 'store' | 'confirmFileSizeWarning'
		| 'prepareScapeAssociation'
	>,
	request: Readonly<{
		assertReadyToCommit(): void;
		associate?: boolean;
		fileName: string;
		prepared: Exclude<NativePreparedSave, { readonly mode: 'cancelled' }>;
		project: NativeProjectDocument;
		signal: AbortSignal;
	}>,
): Promise<NativeScapePublication> {
	const prepared = request.prepared;
	if (prepared.mode === 'stream') {
		return publishDirectScape(runtime, { ...request, prepared });
	}
	const exported = await runtime.exportScapeProject(request.project, runtime.store, {
		externalMedia: runtime.fileService?.isDesktop === true,
		signal: request.signal, confirmFileSizeWarning: runtime.confirmFileSizeWarning, assertCurrent: request.assertReadyToCommit,
	});
	if (!(exported.blob instanceof Blob)) {
		throw new TypeError('The fallback Scape export did not produce a Blob.');
	}
	const confirmAssociation = await prepareScapePublication(runtime, request);
	request.assertReadyToCommit();
	const saved = await runtime.fileService.saveFile({
		purpose: 'project',
		blob: exported.blob,
		suggestedName: request.fileName,
		mimeType: runtime.scapeMimeType,
		target: prepared.target,
		useFileSystemAccess: false,
		signal: request.signal,
	});
	if (saved.cancelled) throw new DOMException('The file save was cancelled.', 'AbortError');
	await recordScapeArchiveManifest(runtime, {
		projectId: request.project.id,
		archive: exported.blob, fileName: savedScapeFileName(saved, request.fileName),
		projectTitle: String(request.project?.title ?? '') || null, signal: request.signal,
	});
	return { exported, saved, confirmAssociation };
}

type NativeScapePublication = Readonly<{
	exported: ScapeExportResult;
	saved: NativeSavedFile;
	confirmAssociation?: () => Promise<boolean>;
}>;

function prepareScapePublication(
	runtime: Pick<NativeProjectServiceRuntime, 'prepareScapeAssociation'>,
	request: Readonly<{ associate?: boolean; project: NativeProjectDocument; assertReadyToCommit(): void }>,
): ReturnType<NonNullable<NativeProjectServiceRuntime['prepareScapeAssociation']>> {
	if (!request.associate || !runtime.prepareScapeAssociation) return undefined;
	request.assertReadyToCommit();
	return runtime.prepareScapeAssociation(request.project.id);
}

export interface NativeRetainedScapeArchive {
	readonly projectId: string;
	readonly archive: Blob;
	readonly manifest: NativeScapeManifest;
	readonly cleanup?: () => Promise<void>;
	readonly copySource?: ScapeArchiveByteSource;
	readonly projectCopySourceId?: string;
}

/** Orchestrate the unchanged-copy save of a retained future-schema archive. */
export async function saveNativeScapeArchiveCopy(
	runtime: Pick<NativeProjectServiceRuntime,
	'copyFutureScapeArchive' | 'ensureProjectFileName' | 'fileService'
	| 'projectFileExtension' | 'publishDocumentSnapshot' | 'scapeMimeType' | 'state'>,
	request: Readonly<{
		assertReady(): void;
		beginWriting(): void;
		fallbackFileName: unknown;
		options: SaveScapeOptions;
		retained: NativeRetainedScapeArchive;
		signal: AbortSignal;
	}>,
): Promise<(NativeSavedFile & { readonly manifest: NativeScapeManifest })
| Readonly<{ cancelled: true }>> {
	// The bytes are copied unchanged; only the name follows the saving product.
	const { fileName, prepared } = await beginNativeScapeSave(runtime, {
		fallbackFileName: request.fallbackFileName, options: request.options, signal: request.signal,
		projectCopySourceId: request.retained.projectCopySourceId,
	});
	if (prepared.mode === 'cancelled') return { cancelled: true };
	try {
		request.assertReady();
		request.beginWriting();
	} catch (error) { return abortNativeScapeSave(prepared, error); }
	const { saved } = await publishNativeScapeArchiveCopy(runtime, {
		projectId: request.retained.projectId,
		archive: request.retained.archive,
		copySource: request.retained.copySource,
		assertReadyToCommit: request.assertReady,
		fileName, prepared, signal: request.signal,
	});
	return { ...saved, manifest: request.retained.manifest };
}

/** Save a retained future-schema archive as an exact byte copy, never re-serializing. */
export async function publishNativeScapeArchiveCopy(
	runtime: Pick<NativeProjectServiceRuntime,
	'copyFutureScapeArchive' | 'fileService' | 'publishDocumentSnapshot' | 'scapeMimeType' | 'state'>,
	request: Readonly<{
		projectId: string;
		archive: Blob;
		copySource?: ScapeArchiveByteSource;
		assertReadyToCommit(): void;
		fileName: string;
		prepared: Exclude<NativePreparedSave, { readonly mode: 'cancelled' }>;
		signal: AbortSignal;
	}>,
): Promise<Readonly<{
	copied: Readonly<{ byteLength: number; schemaVersion: number }>;
	saved: NativeSavedFile;
}>> {
	const prepared = request.prepared;
	if (prepared.mode === 'stream') {
		let publication: Readonly<{
			copied: Readonly<{ byteLength: number; schemaVersion: number }>;
			saved: NativeSavedFile;
		}> | null = null;
		try {
			const writable = await prepared.createWritable(request.archive.size);
			const writer = writable.getWriter();
			let copied;
			try {
				copied = await runtime.copyFutureScapeArchive(
					request.copySource ?? request.archive,
					(bytes) => writer.write(bytes),
					{ signal: request.signal },
				);
				await writer.close();
			} catch (error) {
				await writer.abort(error).catch(() => undefined);
				throw error;
			}
			if (copied.byteLength !== request.archive.size
				|| prepared.bytesWritten() !== copied.byteLength) {
				throw new Error('The staged archive copy does not match the original byte count.');
			}
			request.assertReadyToCommit();
			const saved = await prepared.commit();
			publication = { copied, saved };
		} catch (error) {
			try {
				await prepared.abort(error);
			} catch (cleanupError) {
				throw new AggregateError(
					[error, cleanupError],
					'The archive copy and destination cleanup both failed.',
						{ cause: cleanupError },
				);
			}
			throw error;
		}
		await recordScapeArchiveManifest(runtime, {
			projectId: request.projectId,
			archive: request.archive, fileName: savedScapeFileName(publication.saved, request.fileName), signal: request.signal,
		});
		return publication;
	}
	let validatedBytes = 0;
	const copied = await runtime.copyFutureScapeArchive(
		request.copySource ?? request.archive,
		(bytes) => { validatedBytes += bytes.byteLength; },
		{ signal: request.signal },
	);
	if (copied.byteLength !== request.archive.size || validatedBytes !== copied.byteLength) {
		throw new Error('The validated archive does not match the original byte count.');
	}
	request.assertReadyToCommit();
	const saved = await runtime.fileService.saveFile({
		purpose: 'project',
		blob: request.archive,
		suggestedName: request.fileName,
		mimeType: runtime.scapeMimeType,
		target: prepared.target,
		useFileSystemAccess: false,
		signal: request.signal,
	});
	if (saved.cancelled) throw new DOMException('The file save was cancelled.', 'AbortError');
	await recordScapeArchiveManifest(runtime, {
		projectId: request.projectId,
		archive: request.archive, fileName: savedScapeFileName(saved, request.fileName), signal: request.signal,
	});
	return { copied, saved };
}

async function publishDirectScape(
	runtime: Pick<NativeProjectServiceRuntime,
	'exportScapeProject' | 'fileService' | 'lifetime' | 'publishDocumentSnapshot' | 'state' | 'store' | 'confirmFileSizeWarning' | 'prepareScapeAssociation'>,
	request: Readonly<{
		assertReadyToCommit(): void;
		associate?: boolean;
		fileName: string;
		prepared: Extract<NativePreparedSave, { readonly mode: 'stream' }>;
		project: NativeProjectDocument;
		signal: AbortSignal;
	}>,
): Promise<NativeScapePublication> {
	let publication: NativeScapePublication;
	let desktopReadback: unknown;
	try {
		const exported = await runtime.exportScapeProject(request.project, runtime.store, {
			externalMedia: runtime.fileService?.isDesktop === true,
			createWritable: (maximumBytes) => request.prepared.createWritable(maximumBytes),
			signal: request.signal, confirmFileSizeWarning: runtime.confirmFileSizeWarning, assertCurrent: request.assertReadyToCommit,
		});
		if (exported.blob !== null) throw new TypeError('The direct Scape export assembled an unexpected Blob.');
		if (!Number.isSafeInteger(exported.byteLength)
			|| exported.byteLength !== request.prepared.bytesWritten()) {
			throw new Error('The staged Scape output does not match the archive writer byte count.');
		}
		const confirmAssociation = await prepareScapePublication(runtime, request);
		request.assertReadyToCommit();
		const readback = runtime.fileService?.isDesktop && runtime.fileService.withScapeReadDescriptor && runtime.fileService.releaseRead;
		const { scapeReadback, ...saved } = await request.prepared.commit(readback ? { scapeReadback: true } : undefined);
		desktopReadback = scapeReadback;
		publication = { exported, saved, confirmAssociation };
	} catch (error) {
		return abortNativeScapeSave(request.prepared, error);
	}
	const archive = directReadback(publication, runtime.fileService, desktopReadback);
	try {
		// The commit can succeed while its project or original destination retires.
		request.signal.throwIfAborted();
		request.assertReadyToCommit();
	} catch {
		void archive?.release?.().catch(() => undefined);
		return publication;
	}
	const report = {
		projectId: request.project.id,
		fileName: savedScapeFileName(publication.saved, request.fileName),
		projectTitle: String(request.project?.title ?? '') || null,
	};
	if (archive) {
		verifyCommittedScapeArchive(runtime, { ...report, archive, signal: runtime.lifetime.signal ?? request.signal });
	} else await recordScapeArchiveManifest(runtime, { ...report, archive: null, signal: request.signal });
	return publication;
}

function directReadback({ saved, exported }: NativeScapePublication, fileService: NativeProjectFileService,
	desktopReadback: unknown): ScapeArchiveFileReadback | null {
	if (exported.byteLength === undefined) return null;
	const committed = { byteLength: exported.byteLength, manifest: exported.manifest };
	if (saved.method === 'desktop' && desktopReadback !== undefined) {
		const withDescriptor = fileService.withScapeReadDescriptor?.bind(fileService);
		if (!withDescriptor) return null;
		return {
			committed,
			async withFile(signal, consume) {
				if (desktopReadback === null) throw new Error('The saved project is no longer available for checksum verification.');
				return withDescriptor(desktopReadback, { signal }, consume);
			},
			async release() {
				if (desktopReadback && typeof desktopReadback === 'object' && 'id' in desktopReadback && typeof desktopReadback.id === 'string') {
					await fileService.releaseRead?.(desktopReadback.id);
				}
			},
		};
	}
	const handle = saved.fileHandle as Readonly<{ getFile?: () => PromiseLike<File> }> | null | undefined;
	const read = handle?.getFile;
	if (saved.method !== 'file-system-access' || typeof read !== 'function') return null;
	return {
		committed,
		async withFile(signal, consume) { return consume(await awaitScapeReadOperation(() => read.call(handle), signal)); },
	};
}

function savedScapeFileName(saved: NativeSavedFile, fallback: string): string {
	return typeof saved.fileName === 'string' && saved.fileName ? saved.fileName : fallback;
}
