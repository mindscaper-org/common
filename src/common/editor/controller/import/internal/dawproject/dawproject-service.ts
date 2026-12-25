/* SPDX-License-Identifier: AGPL-3.0-only */

import { readDawprojectArchive, type DawprojectArchive, type DawprojectArchiveFile, writeDawprojectArchive, writeDawprojectArchiveToStream } from '../../../../dawproject-archive.ts'; import { createLocalizedError, setLocalizedStatus, type LocalizedPresentationMessage } from '../../../../../i18n/presentation-message.ts';
import { createDawprojectExport, type DawprojectExportResult } from '../../../../dawproject-export.ts';
import {
	DAWPROJECT_FILE_EXTENSION,
	DAWPROJECT_MIME_TYPE,
	type DawprojectMetadataIssue,
	entryBaseName,
	isDawprojectFileName,
} from '../../../../dawproject-format.ts';
import { readDawprojectDeviceStates } from '../../../../dawproject-import-device-states.ts';
import { parseDawprojectDocument } from '../../../../dawproject-import.ts';
import { dawprojectArrangementAudioReferences } from '../../../../dawproject-arrangement-media.ts';
import { buildDawprojectProject, dawprojectImportedAudioMimeType, type DawprojectDecodedMediaInfo } from '../../../../dawproject-import-project.ts';
import { persistInterchangeMidiSources, withInterchangeMidiSourceLayouts } from '../interchange/persist-interchange-midi-sources.ts';
import { createCurrentAudioEditorProject } from '../../../../project-current.ts';
import { AUDIO_EDITOR_PCM_CHUNK_FRAMES } from '../../../../pcm-chunks.js';
import { admitAudioImportChannelCount } from '../audio-import-channel-admission.ts';
import { projectForRuntimeConsumers } from '../../../../project-current-runtime.ts';
import { projectInterchangeMulticamera, reportInterchangeMulticameraConversion } from '../../../../interchange-multicamera-delivery.ts';
import { admitInterchangeVisualProject, reportInterchangeVisualOmissions } from '../../../../interchange-visual-admission.ts';
import { DAWPROJECT_BLOB_EXPORT_BYTE_LIMIT, dawprojectWavByteLength, dawprojectWavStream } from './dawproject-export-audio.ts';
import { assertDawprojectCompressedWorkingBudget, COMPRESSED_DECODER_RESERVE_BYTES, stageDawprojectCompressedSource } from './dawproject-import-compressed.ts';
import { inspectWavBlobPcm } from '../../../../wav-import.js';
import { createWavBlobPcmChunkReader, type WavBlobPcmChunkReader, type WavPcmDescriptor } from '../../../../wav-pcm-chunk-reader.ts';
import type { BlobLike } from '../../../../storage/media-records.ts';
import type { PreparedStreamedAudioImport } from '../../../../browser-streamed-audio-import.ts';
import { confirmFileSizeWarning } from '../../../shared/file-size-warning.ts';
import type { SourceProvenanceV1 } from '../../../../source-provenance.ts';

import { EDITOR_PROJECT_TASK_SCOPE, isCurrentAssertion, type EditorProjectToken, type EditorTaskOptions, type EditorTaskScope } from '../../../shared/lifecycle.ts';
import type {
	NativeProgress,
	NativeProjectAudioSource,
	NativeProjectDocument,
	NativeProjectFile,
	NativeProjectServiceRuntime,
	NativeSavedFile,
} from '../../../document/native-project-types.ts';

/**
 * DAWproject open and export, composed into the native project service.
 *
 * Open stages each source before building and switching to the project. A
 * failure leaves the previous project active and rolls back staged PCM.
 * Export follows the interchange path: the report is published before the
 * save dialog, so a cancelled save still leaves the omissions readable.
 *
 * The task-ownership helpers are the native service's own closures, handed in
 * rather than duplicated, because `state.importing` and the save-state flags
 * are shared UI state that must have exactly one owner.
 */

export interface DawprojectServiceOperation {
	readonly task: EditorTaskScope;
	readonly projectToken: EditorProjectToken;
}

export interface DawprojectServiceHelpers {
	beginProjectTask(name: string, expectedProjectId?: string, options?: EditorTaskOptions): DawprojectServiceOperation;
	assertOwnership(task: EditorTaskScope, token: EditorProjectToken): void;
	beginImport(task: EditorTaskScope): void;
	finishImport(task: EditorTaskScope): void;
	persistSourceChunks(
		project: NativeProjectDocument,
		sourceId: string,
		chunks: AsyncIterable<readonly Float32Array[]>,
		persistedSourceIds: string[],
		operation: DawprojectServiceOperation,
	): Promise<void>;
	updateNativeProjectProgress(
		progress: NativeProgress,
		prefix: string,
		task?: EditorTaskScope,
		projectToken?: EditorProjectToken,
		range?: Readonly<{ start: number; end: number }>,
		localization?: LocalizedPresentationMessage,
	): void;
	requireProject(): NativeProjectDocument;
}

export interface SaveDawprojectOptions {
	readonly fileName?: string;
}

export interface DawprojectOpenResult extends Readonly<Record<string, unknown>> {
	readonly project: NativeProjectDocument;
	readonly report: unknown;
}

/** One inflated archive entry plus one PCM packet may be resident during import. */
export const DAWPROJECT_IMPORT_WORKING_BYTE_LIMIT = 256 * 1024 * 1024;

export function createDawprojectService(runtime: NativeProjectServiceRuntime, helpers: DawprojectServiceHelpers) {
	return Object.freeze({ openDawproject, saveDawproject });

	async function openDawproject(file: NativeProjectFile): Promise<DawprojectOpenResult | undefined> {
		if (!file || !isDawprojectFileName(String(file.name || ''))) {
			throw new TypeError(runtime.copy.chooseDawprojectFile ?? 'Choose a DAWproject file (.dawproject).');
		}
		if (runtime.editingBlocked(true)) return undefined;
		const operation = helpers.beginProjectTask('native-project-open');
		const signal = operation.task.signal;
		const assertReady = (): void => { helpers.assertOwnership(operation.task, operation.projectToken); };
		const persistedSourceIds: string[] = [];
		let importedProject: NativeProjectDocument | null = null;
		let activated = false;
		let archive: DawprojectArchive | null = null;
		helpers.beginImport(operation.task);
		setLocalizedStatus(runtime.setStatus, runtime.copy, "importing");
		try {
			const storage = globalThis.navigator?.storage;
			const temporaryDirectory = runtime.fileService.isDesktop && storage?.getDirectory
				? await Promise.resolve().then(() => storage.getDirectory())
					.then((directory) => directory.getDirectoryHandle('soundscaper-dawproject-import', { create: true }))
					.catch(() => undefined)
				: undefined;
			let metadataIssue: DawprojectMetadataIssue | undefined;
			const onMetadataIssue = (issue: DawprojectMetadataIssue): void => { metadataIssue = issue; };
			archive = await readDawprojectArchive(file, { signal, confirmFileSizeWarning: runtime.confirmFileSizeWarning,
				onMetadataIssue,
				...(temporaryDirectory ? { temporaryDirectory, maximumEntryBytes: Number.MAX_SAFE_INTEGER } : {}) });
			assertReady();
			const document = parseDawprojectDocument(archive.projectXml, archive.metadataXml, { maximumBytes: archive.xmlMaximumBytes, onMetadataIssue });
			const references = dawprojectArrangementAudioReferences(document);
			const media = new Map<string, DawprojectDecodedMediaInfo | null>();
			const damagedMedia = new Set<string>();
			const stagedSourceIds = new Map<string, string>();
			const sourceProvenance = new Map<string, SourceProvenanceV1>();
			for (const [index, reference] of references.entries()) {
				const entrySize = archive.entrySize(reference.path);
				if (entrySize === null) continue;
				let usesMemory = !temporaryDirectory;
				let admittedWorkingBytes = DAWPROJECT_IMPORT_WORKING_BYTE_LIMIT;
				const admitMemory = async (bytes: number) => {
					admittedWorkingBytes = await confirmFileSizeWarning(bytes + COMPRESSED_DECODER_RESERVE_BYTES,
						admittedWorkingBytes, `DAWproject media ${reference.path}`, {
							confirmFileSizeWarning: runtime.confirmFileSizeWarning, signal, assertCurrent: assertReady });
					usesMemory = true;
				};
				if (usesMemory) await admitMemory(entrySize);
				const blob = await archive.readEntry(reference.path, { admitMemoryFallback: admitMemory,
					onDamagedPayload: () => { damagedMedia.add(reference.path); } });
				assertReady();
				if (!blob) continue;
				let prepared: PreparedStreamedAudioImport | null = null;
				try {
					if (blob.size === 0) { media.set(reference.path, null); continue; }
					if (usesMemory) await admitMemory(blob.size);
					const wav = await inspectPcmWav(blob, signal);
					if (!wav && runtime.prepareDawprojectAudio) {
						if (usesMemory) assertDawprojectCompressedWorkingBudget(blob.size, admittedWorkingBytes, reference.path);
						try { prepared = await runtime.prepareDawprojectAudio(blob, entryBaseName(reference.path), signal); }
						catch (error) {
							if (error instanceof RangeError || (error instanceof Error && error.name === 'AbortError')) throw error;
							assertReady();
						}
					}
					assertReady();
					if (!wav && !prepared) {
						media.set(reference.path, null);
						continue;
					}
					const info = wav ?? prepared!.descriptor;
					admitAudioImportChannelCount(info.channelCount);
					const sourceBytes = info.frameCount * info.channelCount * Float32Array.BYTES_PER_ELEMENT;
					if (!Number.isSafeInteger(sourceBytes)) {
						throw new RangeError(`DAWproject media ${reference.path} exceeds the supported source byte count.`);
					}
					const chunkFrames = Math.min(runtime.sourceChunkFrames, AUDIO_EDITOR_PCM_CHUNK_FRAMES);
					if (usesMemory && wav) await confirmFileSizeWarning(blob.size + Math.min(info.frameCount, chunkFrames)
						* (wav.blockAlign + info.channelCount * Float32Array.BYTES_PER_ELEMENT), admittedWorkingBytes,
						`DAWproject media ${reference.path}`, { confirmFileSizeWarning: runtime.confirmFileSizeWarning,
							signal, assertCurrent: assertReady });
					await runtime.preflightStorage(sourceBytes, 'import');
					assertReady();
					const sourceId = runtime.createStableId('source');
					const staged = stagedProjectSource(sourceId, reference.path, info);
					if (wav) {
						const reader = createWavBlobPcmChunkReader(blob, { descriptor: wav, chunkFrames });
						await helpers.persistSourceChunks(staged, sourceId,
							readWavChunks(reader, signal), persistedSourceIds, operation);
					} else if (!await stageDawprojectCompressedSource(runtime.store, prepared!,
						staged.sources[0] as NativeProjectAudioSource, chunkFrames, signal,
						assertReady, persistedSourceIds)) {
						media.set(reference.path, null);
						continue;
					}
					assertReady();
					const { prepareSessionMediaProvenance } = await import('../imported-source-provenance.ts');
					sourceProvenance.set(reference.path, await prepareSessionMediaProvenance(blob, {
						originalFileName: entryBaseName(reference.path), mimeType: dawprojectImportedAudioMimeType(reference.path),
						createContributionId: () => runtime.createStableId('contribution'), signal,
					}));
					assertReady();
					stagedSourceIds.set(reference.path, sourceId);
					media.set(reference.path, info);
					helpers.updateNativeProjectProgress(
						{ value: (index + 1) / references.length }, runtime.copy.importing, operation.task, operation.projectToken, undefined, { key: 'importing' },
					);
				} finally { try { prepared?.dispose(); } finally { await archive.releaseEntry(reference.path); } }
			}
			const { states: deviceStates, damagedPaths: damagedDeviceStates } = await readDawprojectDeviceStates(document, archive, assertReady);
			const plan = buildDawprojectProject(document, {
				deviceStates, damagedDeviceStates, damagedMedia, metadataIssue,
				fileName: String(file.name), media, stagedSourceIds, sourceProvenance, createStableId: runtime.createStableId,
			});
			const layouts = await persistInterchangeMidiSources(runtime, helpers, operation, plan.midiSources, persistedSourceIds);
			const projectOptions = withInterchangeMidiSourceLayouts(plan.project, layouts);
			const created = createCurrentAudioEditorProject(projectOptions as never);
			// Source-derived options enter the active product through its constructor;
			// Soundscaper's adapter also preserves its richer routing authority.
			importedProject = runtime.adaptAudacityProject
				? await runtime.adaptAudacityProject(created, plan.routingContext)
				: runtime.createImportedProject ? await runtime.createImportedProject({ ...projectOptions, mixer: plan.routingContext.mixerGraph }) : runtime.loadProject(created).project;
			assertReady();
			const retainedIds = new Set([...plan.media.map((binding) => binding.sourceId), ...plan.midiSources.map(source => source.sourceId)]);
			for (const sourceId of persistedSourceIds) {
				if (!retainedIds.has(sourceId)) await Promise.resolve(runtime.store.deleteSource(sourceId));
			}
			await runtime.switchProject(importedProject, { readOnly: false, save: true });
			activated = true;
			operation.task.assertCurrent();
			runtime.projectGeneration.capture(importedProject.id);
			runtime.state.deliveryReport = plan.report;
			setLocalizedStatus(runtime.setStatus, runtime.copy, 'dawprojectOpened', undefined, 'success', { fallback: 'DAWproject imported.' });
			runtime.publishDocumentSnapshot();
			return Object.freeze({ project: importedProject, report: plan.report });
		} catch (error) {
			const importedProjectIsCurrent = importedProject !== null && runtime.getProject()?.id === importedProject.id;
			if (!activated && !importedProjectIsCurrent) {
				for (const sourceId of persistedSourceIds) {
					await Promise.resolve(runtime.store.deleteSource(sourceId)).catch(() => undefined);
				}
			}
			throw error;
		} finally {
			await archive?.close().catch(() => undefined);
			helpers.finishImport(operation.task);
			operation.task.finish();
		}
	}

	async function saveDawproject(options: SaveDawprojectOptions = {}): Promise<NativeSavedFile & Readonly<{
		fileName: string;
		report: unknown;
	}>> {
		const snapshot = helpers.requireProject();
		const operation = helpers.beginProjectTask('dawproject-export', snapshot.id, { scope: EDITOR_PROJECT_TASK_SCOPE });
		const { signal } = operation.task;
		const assertReady = (): void => { helpers.assertOwnership(operation.task, operation.projectToken); };
		const saving = runtime.copy.dawprojectSaving ?? 'Exporting DAWproject';
		try {
			setLocalizedStatus(runtime.setStatus, runtime.copy, 'dawprojectSaving', undefined, undefined, { fallback: 'Exporting DAWproject' });
			// Project exchange carries editable folder and leaf gates separately;
			// render-profile folder flattening would duplicate those gates.
			const active = projectInterchangeMulticamera(snapshot, runtime.projectForRuntimeConsumers);
			const admission = admitInterchangeVisualProject(active, snapshot);
			const selected = admission.project;
			const delivered = projectForRuntimeConsumers(selected as never);
			const embeddableVideoSourceIds = typeof runtime.store.loadMediaAsset === 'function'
				? snapshot.sources.filter((source) => source.kind === 'video').map((source) => source.id)
				: [];
			const exportRequest = {
				project: delivered,
				title: snapshot.title,
				application: {
					name: runtime.product?.name ?? 'Soundscaper',
					version: runtime.applicationVersion ?? 'unknown',
				},
				embeddableVideoSourceIds,
			};
			const planned = createDawprojectExport(exportRequest);
			let offlineAudioSourceIds = missingDawprojectAudioSources(runtime, snapshot, planned.media);
			if (offlineAudioSourceIds.size && runtime.recoverOfflineTimelineSources) {
				await runtime.recoverOfflineTimelineSources(signal, offlineAudioSourceIds);
				assertReady();
				offlineAudioSourceIds = missingDawprojectAudioSources(runtime, snapshot, planned.media);
			}
			const generated = offlineAudioSourceIds.size ? createDawprojectExport({ ...exportRequest, offlineAudioSourceIds }) : planned;
			const exported = { ...generated, report: reportInterchangeMulticameraConversion(
				reportInterchangeVisualOmissions(generated.report, admission.omissions), snapshot, delivered,
			) };
			// Publish before the save dialog: a cancelled save keeps the report.
			runtime.state.deliveryReport = exported.report;
			runtime.publishDocumentSnapshot();
			const fileName = options.fileName ? withDawprojectExtension(options.fileName) : exported.fileName;
			assertReady();
			const sourceById = new Map(snapshot.sources.map((source) => [source.id, source]));
			const media = exported.media.map(entry => {
				const source = sourceById.get(entry.sourceId);
				if (!source) throw new Error(`DAWproject export has no source for ${entry.path}.`);
				return { entry, source };
			});
			let maximumArchiveBytes = new TextEncoder().encode(exported.projectXml).byteLength
				+ new TextEncoder().encode(exported.metadataXml).byteLength
				+ (media.length + 2) * 1024 + 1024 * 1024;
			for (const { entry, source } of media) {
				const bytes = entry.kind === 'audio'
					? dawprojectWavByteLength(source as NativeProjectAudioSource)
					: (await mediaBlob(source)).size;
				maximumArchiveBytes += bytes;
				if (!Number.isSafeInteger(maximumArchiveBytes)) {
					throw new RangeError('The DAWproject archive exceeds the supported byte count.');
				}
				assertReady();
			}
			const prepared = await runtime.fileService.prepareSave({
				purpose: 'interchange', suggestedName: fileName, mimeType: DAWPROJECT_MIME_TYPE,
				types: [{ description: 'DAWproject', accept: { [DAWPROJECT_MIME_TYPE]: [DAWPROJECT_FILE_EXTENSION] } }],
				useFileSystemAccess: true, signal,
			});
			if (prepared.mode === 'cancelled') throw new DOMException('The file save was cancelled.', 'AbortError');
			async function* files(): AsyncGenerator<DawprojectArchiveFile> {
				for (const [index, { entry, source }] of media.entries()) {
					assertReady();
					yield entry.kind === 'audio'
						? { path: entry.path, stream: dawprojectWavStream(runtime, source as NativeProjectAudioSource, signal) }
						: { path: entry.path, blob: await mediaBlob(source) };
					assertReady();
					helpers.updateNativeProjectProgress(
						{ value: (index + 1) / media.length }, saving, operation.task, operation.projectToken, undefined, { key: 'dawprojectSaving', fallback: saving },
					);
				}
			}
			let saved: NativeSavedFile;
			if (prepared.mode === 'stream') {
				try {
					assertReady();
					const writable = await prepared.createWritable(maximumArchiveBytes);
					assertReady();
					await writeDawprojectArchiveToStream(
						{ projectXml: exported.projectXml, metadataXml: exported.metadataXml, files: files() },
						writable, { signal },
					);
					assertReady();
					saved = await prepared.commit();
				} catch (error) {
					try { await prepared.abort(error); }
					catch (cleanupError) {
						throw new AggregateError([error, cleanupError], 'The DAWproject export and destination cleanup both failed.', { cause: cleanupError });
					}
					throw error;
				}
			} else {
				assertReady();
				await confirmFileSizeWarning(maximumArchiveBytes, DAWPROJECT_BLOB_EXPORT_BYTE_LIMIT, 'DAWproject export', { signal, assertCurrent: assertReady, confirmFileSizeWarning: runtime.confirmFileSizeWarning });
				await runtime.preflightStorage(maximumArchiveBytes, 'export');
				assertReady();
				const blob = await writeDawprojectArchive(
					{ projectXml: exported.projectXml, metadataXml: exported.metadataXml, files: files() },
					{ signal },
				);
				assertReady();
				saved = await runtime.fileService.saveFile({
					purpose: 'interchange', suggestedName: fileName, mimeType: DAWPROJECT_MIME_TYPE,
					blob, target: prepared.target, useFileSystemAccess: false,
					signal,
				});
			}
			if (saved.cancelled) throw new DOMException('The file save was cancelled.', 'AbortError');
			if (isCurrentAssertion(assertReady)) {
				if (offlineAudioSourceIds.size) {
					setLocalizedStatus(runtime.setStatus, runtime.copy, 'dawprojectSavedOfflineAudio', undefined, 'info', {
						fallback: 'DAWproject exported with offline audio. See the Delivery Report for details.',
					});
				} else setLocalizedStatus(runtime.setStatus, runtime.copy, 'dawprojectSaved', undefined, 'success', { fallback: 'DAWproject exported.' });
				runtime.publishDocumentSnapshot();
			}
			const savedFileName = typeof saved.fileName === 'string' && saved.fileName ? saved.fileName : fileName;
			return Object.freeze({ ...saved, fileName: savedFileName, report: exported.report });
		} finally {
			operation.task.finish();
		}
	}

	async function mediaBlob(source: NativeProjectDocument['sources'][number]): Promise<BlobLike> {
		const unavailable = (): Error => createLocalizedError(Error, runtime.copy, 'sourcePcmUnavailable', { source: source.name || source.id });
		const blob = await runtime.store.loadMediaAsset?.(source.storageKey ?? source.id);
		if (!blob) throw unavailable();
		return blob;
	}
}

/** Use the actual member plan, including media reached through the arrangement projection. */
function missingDawprojectAudioSources(
	runtime: Pick<NativeProjectServiceRuntime, 'hasMissingTimelineSources'>,
	snapshot: NativeProjectDocument,
	media: DawprojectExportResult['media'],
): ReadonlySet<string> {
	const clips = media.filter(entry => entry.kind === 'audio')
		.map(({ sourceId }) => ({ id: sourceId, sourceId, kind: 'audio' }));
	if (!runtime.hasMissingTimelineSources({ ...snapshot, clips })) return new Set();
	return new Set(clips.filter(clip => runtime.hasMissingTimelineSources({ ...snapshot, clips: [clip] })).map(clip => clip.sourceId));
}

async function inspectPcmWav(blob: Blob, signal: AbortSignal): Promise<WavPcmDescriptor | null> {
	const signature = String.fromCharCode(...new Uint8Array(await blob.slice(0, 4).arrayBuffer()));
	if (!['RIFF', 'RF64', 'BW64'].includes(signature)) return null;
	try {
		return await inspectWavBlobPcm(blob, { signal }) as WavPcmDescriptor;
	} catch (error) {
		if (signal.aborted) throw error;
		// Compressed or unusual WAV formats still belong to the codec fallback.
		return null;
	}
}

function stagedProjectSource(id: string, path: string, info: DawprojectDecodedMediaInfo): NativeProjectDocument {
	return {
		id: `staging-${id}`,
		title: 'DAWproject staging',
		schemaVersion: 17,
		sources: [{
			kind: 'audio', id, storageKey: id, name: entryBaseName(path), mimeType: dawprojectImportedAudioMimeType(path),
			frameCount: info.frameCount, channelCount: info.channelCount, sampleRate: info.sampleRate,
		}],
		clips: [],
	};
}

async function* readWavChunks(reader: WavBlobPcmChunkReader, signal: AbortSignal): AsyncGenerator<readonly Float32Array[]> {
	for (let index = 0; index < reader.chunkCount; index += 1) {
		signal.throwIfAborted();
		yield (await reader.readChunk(index, { signal })).channels;
	}
}

function withDawprojectExtension(fileName: string): string {
	const trimmed = String(fileName).trim() || 'project';
	return isDawprojectFileName(trimmed) ? trimmed : `${trimmed}${DAWPROJECT_FILE_EXTENSION}`;
}
