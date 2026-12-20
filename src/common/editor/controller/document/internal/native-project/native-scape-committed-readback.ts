/* SPDX-License-Identifier: AGPL-3.0-only */

import { awaitScapeReadOperation } from '../../../../../scape/abort.ts';
import type { ScapeArchiveWriteEvidence } from '../../../../scape-archive-manifest.ts';
import type { NativeProjectFileService, NativeProjectServiceRuntime, NativeSavedFile } from '../../native-project-types.ts';
import { recordScapeArchiveManifest, verifyCommittedScapeArchive, type ScapeArchiveFileReadback } from '../scape/scape-archive-manifest-action.ts';

export function requestDesktopScapeReadback(fileService: NativeProjectFileService | undefined): boolean {
	return Boolean(fileService?.isDesktop && fileService.withScapeReadDescriptor && fileService.releaseRead);
}

/** Retire late receipts and give background verification only the committed destination. */
export async function publishSavedScapeChecksumReadback(
	runtime: Pick<NativeProjectServiceRuntime, 'fileService' | 'lifetime' | 'publishDocumentSnapshot' | 'state'>,
	request: Readonly<{
		assertReadyToCommit(): void;
		committed: ScapeArchiveWriteEvidence;
		desktopReadback: unknown;
		fileName: string;
		projectId: string;
		projectTitle?: string | null;
		saved: NativeSavedFile;
		signal: AbortSignal;
	}>,
): Promise<void> {
	const { assertReadyToCommit, committed, desktopReadback, fileName, projectId, projectTitle, saved, signal } = request;
	const archive = directReadback(committed, saved, runtime.fileService, desktopReadback);
	try {
		signal.throwIfAborted();
		assertReadyToCommit();
	} catch {
		void archive?.release?.().catch(() => undefined);
		return;
	}
	const report = { fileName, projectId, projectTitle };
	if (archive) verifyCommittedScapeArchive(runtime, { ...report, archive, signal: runtime.lifetime.signal ?? signal });
	else await recordScapeArchiveManifest(runtime, { ...report, archive: null, signal });
}

function directReadback(committed: ScapeArchiveWriteEvidence, saved: NativeSavedFile, fileService: NativeProjectFileService,
	desktopReadback: unknown): ScapeArchiveFileReadback | null {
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
