/* SPDX-License-Identifier: AGPL-3.0-only */

/**
 * The checksum manifest of the last Scape archive written for an open project.
 *
 * It is built by reading the written archive back and digesting what is in it,
 * never by copying the digests the writer computed on the way out. A manifest
 * that repeats the writer's own numbers agrees with the writer by construction
 * and would certify an archive the writer got wrong.
 *
 * A streamed save can also verify its destination when the write receipt holds
 * a readable file handle. Its original write evidence identifies what the
 * reader must find before the independently generated report can be offered.
 */

import {
	saveArchiveManifest,
	type ArchiveManifest,
} from '../../../../archive-manifest.ts';
import type { LocalizedPresentationMessage } from '../../../../../i18n/presentation-message.ts';
import { PROJECT_MEDIA_COPY_BY_LOCALE } from '../../../../../i18n/editor-project-media-copy.ts';
import type { ScapeArchiveByteSource } from '../../../../../scape/archive-byte-source.ts';
import type { ScapeArchiveWriteEvidence } from '../../../../scape-archive-manifest.ts';

export interface ScapeArchiveManifestRuntime {
	/** Session state; the manifest is recorded on it like the delivery report. */
	readonly state: object;
	readonly fileService?: { saveFile?: (request: never) => unknown } | null;
	readonly publishDocumentSnapshot?: () => void;
}

export interface ArchiveManifestSessionRecord {
	readonly manifest: ArchiveManifest | null;
	/** Why no manifest exists, when none does. */
	readonly unavailable: string | null;
	readonly unavailableLocalization?: LocalizedPresentationMessage;
	readonly fileName: string;
}

export interface ScapeArchiveFileReadback {
	readonly withFile: <Value>(signal: AbortSignal, consume: (file: Blob | ScapeArchiveByteSource) => Promise<Value>) => Promise<Value>;
	readonly committed: ScapeArchiveWriteEvidence;
	readonly release?: () => Promise<void>;
}

type ArchiveManifestRequest = Readonly<{
	projectId: string;
	archive: Blob | ScapeArchiveFileReadback | null | undefined;
	fileName: string;
	projectTitle?: string | null;
	signal: AbortSignal;
}>;

interface ProjectArchiveReadback {
	record: ArchiveManifestSessionRecord | null;
	controller?: AbortController;
}

const readbacks = new WeakMap<object, Map<string, ProjectArchiveReadback>>();

export function currentScapeArchiveManifest(state: object, projectId: unknown): ArchiveManifestSessionRecord | null {
	return typeof projectId === 'string' ? readbacks.get(state)?.get(projectId)?.record ?? null : null;
}

export function retireScapeArchiveManifests(state: object, retainProject: (id: string) => boolean): void {
	const projects = readbacks.get(state);
	if (!projects) return;
	for (const [id, readback] of projects) {
		if (retainProject(id)) continue;
		projects.delete(id);
		readback.controller?.abort();
	}
}

/** Record the manifest of a saved archive, or why one could not be made. */
export function recordScapeArchiveManifest(
	runtime: ScapeArchiveManifestRuntime,
	request: ArchiveManifestRequest,
): Promise<ArchiveManifestSessionRecord> {
	return replaceArchiveManifest(runtime, request);
}

/** A selected-file readback can outlive the completed save, under its own owner. */
export function verifyCommittedScapeArchive(
	runtime: ScapeArchiveManifestRuntime,
	request: ArchiveManifestRequest & Readonly<{ archive: ScapeArchiveFileReadback }>,
): void {
	const controller = new AbortController();
	const signal = AbortSignal.any([controller.signal, request.signal]);
	// Read failures become availability records. Snapshot delivery may also fail during teardown.
	void replaceArchiveManifest(runtime, { ...request, signal }, controller).catch(() => undefined);
}

async function replaceArchiveManifest(
	runtime: ScapeArchiveManifestRuntime,
	request: ArchiveManifestRequest,
	controller?: AbortController,
): Promise<ArchiveManifestSessionRecord> {
	let projects = readbacks.get(runtime.state);
	if (!projects) readbacks.set(runtime.state, projects = new Map());
	const { projectId } = request;
	const previous = projects.get(projectId);
	const pending: ProjectArchiveReadback = { record: controller ? null : previous?.record ?? null, controller };
	projects.set(projectId, pending);
	previous?.controller?.abort();
	const record = await manifestRecord(request);
	if (projects.get(projectId) === pending) {
		if (controller && request.signal.aborted) projects.delete(projectId);
		else {
			pending.record = record;
			pending.controller = undefined;
			runtime.publishDocumentSnapshot?.();
		}
	}
	return record;
}

async function manifestRecord(
	request: ArchiveManifestRequest,
): Promise<ArchiveManifestSessionRecord> {
	const { archive, signal } = request;
	if (!archive) {
		return Object.freeze({
			manifest: null,
			unavailable: PROJECT_MEDIA_COPY_BY_LOCALE.en.archiveStreamed,
			unavailableLocalization: { key: 'ui.projectMedia.archiveStreamed', fallback: PROJECT_MEDIA_COPY_BY_LOCALE.en.archiveStreamed },
			fileName: request.fileName,
		});
	}
	try {
		const inspect = async (file: Blob | ScapeArchiveByteSource): Promise<ArchiveManifest> => {
			const { createScapeArchiveManifest } = await import('../../../../scape-archive-manifest.ts');
			return createScapeArchiveManifest(file, {
				...(request.projectTitle ? { projectTitle: request.projectTitle } : {}),
				committed: archive instanceof Blob ? undefined : archive.committed,
				signal,
			});
		};
		return Object.freeze({
			manifest: archive instanceof Blob ? await inspect(archive) : await archive.withFile(signal, inspect),
			unavailable: null,
			fileName: request.fileName,
		});
	} catch (error) {
		// The archive is written and saved by the time this runs. Evidence about
		// it that could not be gathered is a missing manifest with its reason
		// recorded, never a failed save of a file that is already on disk.
		return Object.freeze({
			manifest: null,
			unavailable: `The written archive could not be read back: ${errorText(error)}`,
			unavailableLocalization: { key: 'ui.projectMedia.archiveUnreadable', parameters: { message: errorText(error) },
				fallback: PROJECT_MEDIA_COPY_BY_LOCALE.en.archiveUnreadable },
			fileName: request.fileName,
		});
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Save the recorded manifest as a report document. */
export async function saveCurrentScapeArchiveManifest(
	runtime: ScapeArchiveManifestRuntime,
	projectId: unknown,
): Promise<Readonly<{ saved: boolean; reason: string | null; localization?: LocalizedPresentationMessage }>> {
	const record = currentScapeArchiveManifest(runtime.state, projectId);
	if (!record?.manifest) {
		return Object.freeze({ saved: false, reason: record?.unavailable ?? PROJECT_MEDIA_COPY_BY_LOCALE.en.noArchive,
			localization: record?.unavailable ? record.unavailableLocalization : {
				key: 'ui.projectMedia.noArchive', fallback: PROJECT_MEDIA_COPY_BY_LOCALE.en.noArchive,
			} });
	}
	const saved = await saveArchiveManifest(
		record.manifest,
		runtime.fileService as Parameters<typeof saveArchiveManifest>[1],
	);
	if (saved.cancelled) return Object.freeze({ saved: false, reason: null });
	return Object.freeze({ saved: true, reason: null });
}
