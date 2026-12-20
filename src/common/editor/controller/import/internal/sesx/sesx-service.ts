/* SPDX-License-Identifier: AGPL-3.0-only */

import { setLocalizedStatus } from '../../../../../i18n/presentation-message.ts';
import { confirmFileSizeWarning } from '../../../shared/file-size-warning.ts';
import { desktopReadCapabilityIdFor } from '../../../../desktop-read-capability-registry.ts';
import { withDesktopReadCleanup } from '../../../../desktop-read-materialization.ts';
import { decodeBomMarkedUtf16 } from '../../../../bom-marked-text.ts';
import { SESX_XML_MAXIMUM_BYTES, type SesxOpenOptions } from '../../../../sesx-format.ts';
import { SES_BINARY_MAXIMUM_BYTES } from '../../../../ses-format.ts';
import { parseSesDocument } from '../../../../ses-import.ts';
import { buildSesProject } from '../../../../ses-import-project.ts';
import { sesxRequiredSourceClips, parseSesxDocument, type SesxAudioReference } from '../../../../sesx-import.ts';
import { buildSesxProject } from '../../../../sesx-import-project.ts';
import { createCurrentAudioEditorProject } from '../../../../project-current.ts';
import { readResolvedSessionMedia } from '../resolved-session-media-read.ts';
import { EDITOR_PROJECT_TASK_SCOPE } from '../../../shared/lifecycle.ts';
import { createSesxMediaStaging, type SesxStagedMediaCoverage } from './sesx-media-staging.ts';
import { resolveBrowserSesxMedia } from './sesx-browser-media.ts';
import type { DawprojectServiceHelpers } from '../dawproject/dawproject-service.ts';
import type {
	NativeProjectDocument, NativeProjectFile,
	NativeProjectFileService, NativeProjectServiceRuntime, NativeSesxReadDescriptor,
} from '../../../document/native-project-types.ts';

export type SesxServiceHelpers = Pick<DawprojectServiceHelpers,
	'beginProjectTask' | 'assertOwnership' | 'beginImport' | 'finishImport'
	| 'persistSourceChunks' | 'updateNativeProjectProgress' | 'requireProject'>;

export interface SesxOpenResult extends Readonly<Record<string, unknown>> {
	readonly project: NativeProjectDocument;
	readonly report: unknown;
	readonly companionFiles: readonly File[];
}

/** Audition session open with scoped desktop media access and staged PCM. */
export function createSesxService(runtime: NativeProjectServiceRuntime, helpers: SesxServiceHelpers) {
	return Object.freeze({ openSesx });

	async function openSesx(file: NativeProjectFile, options: SesxOpenOptions = {}): Promise<SesxOpenResult | undefined> {
		if (!file || !/\.sesx?$/iu.test(String(file.name || ''))) {
			throw new TypeError('Choose a Cool Edit or Adobe Audition session (.ses or .sesx).');
		}
		const legacy = /\.ses$/iu.test(file.name);
		const files = runtime.fileService;
		const sessionReadId = files.isDesktop ? desktopReadCapabilityIdFor(file) : null;
		if (files.isDesktop && !sessionReadId) throw new Error(`Open the ${legacy ? 'SES' : 'SESX'} session through desktop File > Open to grant media access.`);
		return withDesktopReadCleanup(sessionReadId ? [sessionReadId] : [], id => files.releaseSesxSession?.(id), async () => {
			const desktopMedia = sessionReadId ? requireDesktopMedia(files, sessionReadId) : null;
			if (runtime.editingBlocked(true)) return undefined;
			const operation = helpers.beginProjectTask('native-project-open');
			const preparation = desktopMedia ? null : runtime.lifetime.startTask('sesx-browser-preparation', { scope: EDITOR_PROJECT_TASK_SCOPE });
			const signal = preparation ? AbortSignal.any([operation.task.signal, preparation.signal]) : operation.task.signal;
			const assertReady = (): void => {
				preparation?.assertCurrent();
				helpers.assertOwnership(operation.task, operation.projectToken);
			};
			const persistedSourceIds: string[] = [];
			let importedProject: NativeProjectDocument | null = null;
			let activated = false;
			helpers.beginImport(operation.task);
			setLocalizedStatus(runtime.setStatus, runtime.copy, 'importing');
			try {
				const maximumBytes = await confirmFileSizeWarning(file.size, legacy ? SES_BINARY_MAXIMUM_BYTES : SESX_XML_MAXIMUM_BYTES, file.name, {
					confirmFileSizeWarning: runtime.confirmFileSizeWarning, signal, assertCurrent: assertReady });
				const ses = legacy ? parseSesDocument(new Uint8Array(await file.arrayBuffer()), { maximumBytes }) : null;
				const document = ses?.document ?? parseSesxDocument(await readSesxText(file), { maximumBytes });
				assertReady();
				const resolutionIssues = new Map<string, 'ambiguous' | 'scan-limited'>();
				const { consume, media, stagedChannelSources, sourceProvenance } = createSesxMediaStaging(
					runtime, document, persistedSourceIds, signal, assertReady,
				);
				let companionFiles: readonly File[] = [];
				if (desktopMedia) {
					let progress = 0;
					const { withRead, resolveMedia, chooseFolder } = desktopMedia;
					const requirements: DesktopMediaRequirement[] = [];
					for (const [id, clip] of sesxRequiredSourceClips(document)) {
						const reference = document.files.get(id);
						if (reference) requirements.push({ reference, sourceEnd: clip.sourceOutFrame });
					}
					await resolveReferences(desktopMedia.sessionReadId, requirements, resolveMedia, chooseFolder, assertReady,
						async (reference, descriptor, index) => {
							const coverage = await readResolvedSessionMedia(files, descriptor, assertReady, () => withRead([descriptor], { signal }, async (blobs) => {
								const blob = blobs[0];
								if (!blob) throw new Error(`SESX media ${reference.name} was not opened.`);
								return await consume(reference, blob);
							}));
							assertReady();
							progress = Math.max(progress, (index + 1) / requirements.length);
							helpers.updateNativeProjectProgress(
								{ value: progress }, runtime.copy.importing,
								operation.task, operation.projectToken, undefined, { key: 'importing' },
							);
							return coverage;
						}, (reference, status) => {
							if (status === 'missing') resolutionIssues.delete(reference.id);
							else resolutionIssues.set(reference.id, status);
						});
				} else {
					const selected = await resolveBrowserSesxMedia(file.name, document, options, {
						signal, assertCurrent: assertReady, consume,
						reportAmbiguity(reference, ambiguous) {
							if (ambiguous) resolutionIssues.set(reference.id, 'ambiguous');
							else resolutionIssues.delete(reference.id);
						},
					});
					if (selected === null) throw new DOMException('Audition session import was cancelled.', 'AbortError');
					companionFiles = selected;
				}
				const importOptions = {
					fileName: String(file.name), media, resolutionIssues, stagedChannelSources, sourceProvenance, createStableId: runtime.createStableId,
				};
				const plan = ses ? buildSesProject(ses, importOptions) : buildSesxProject(document, importOptions);
				const created = createCurrentAudioEditorProject(plan.project as never);
				importedProject = runtime.adaptAudacityProject
					? await runtime.adaptAudacityProject(created)
					: runtime.createImportedProject ? await runtime.createImportedProject(plan.project) : runtime.loadProject(created).project;
				assertReady();
				const retainedIds = new Set(plan.media.map((binding) => binding.sourceId));
				for (const sourceId of persistedSourceIds) {
					if (!retainedIds.has(sourceId)) await Promise.resolve(runtime.store.deleteSource(sourceId));
				}
				assertReady();
				preparation?.finish();
				await runtime.switchProject(importedProject, { readOnly: false, save: true });
				activated = true;
				operation.task.assertCurrent();
				runtime.projectGeneration.capture(importedProject.id);
				runtime.state.deliveryReport = plan.report;
				setLocalizedStatus(runtime.setStatus, runtime.copy, 'sesxOpened', undefined, 'success', {
					fallback: 'Adobe Audition session imported.',
					...(legacy ? { append: [' ', { key: 'fileMenu', fallback: 'File' },
						' > ', { key: 'deliveryReport', fallback: 'Delivery Report' }] } : {}),
				});
				runtime.publishDocumentSnapshot();
				return Object.freeze({ project: importedProject, report: plan.report, companionFiles });
			} finally {
				const current = importedProject !== null && runtime.getProject()?.id === importedProject.id;
				if (!activated && !current) {
					for (const sourceId of persistedSourceIds) {
						await Promise.resolve(runtime.store.deleteSource(sourceId)).catch(() => undefined);
					}
				}
				preparation?.finish();
				helpers.finishImport(operation.task);
				operation.task.finish();
			}
		});
	}
}

function requireDesktopMedia(files: NativeProjectFileService, sessionReadId: string) {
	const { resolveSesxMedia: resolveMedia, chooseSesxMediaFolder: chooseFolder, withReadDescriptors: withRead } = files;
	if (!resolveMedia || !chooseFolder || !withRead || !files.releaseSesxSession) {
		throw new Error('Desktop SESX media access is unavailable.');
	}
	return { sessionReadId, resolveMedia, chooseFolder, withRead };
}

async function readSesxText(file: NativeProjectFile): Promise<string> {
	const prefix = new Uint8Array(await file.slice(0, 2).arrayBuffer());
	if ((prefix[0] === 0xff && prefix[1] === 0xfe) || (prefix[0] === 0xfe && prefix[1] === 0xff)) {
		const decoded = decodeBomMarkedUtf16(await file.arrayBuffer());
		if (decoded !== null) return decoded;
	}
	return file.text();
}

interface DesktopMediaRequirement {
	readonly reference: SesxAudioReference;
	readonly sourceEnd: number;
}

async function resolveReferences(
	sessionReadId: string,
	requirements: readonly DesktopMediaRequirement[],
	resolve: NonNullable<NativeProjectFileService['resolveSesxMedia']>,
	choose: NonNullable<NativeProjectFileService['chooseSesxMediaFolder']>,
	assertReady: () => void,
	consume: (reference: SesxAudioReference, descriptor: NativeSesxReadDescriptor, index: number) => Promise<SesxStagedMediaCoverage>,
	reportUnresolved: (reference: SesxAudioReference, status: 'missing' | 'ambiguous' | 'scan-limited') => void,
): Promise<void> {
	const unresolved: Array<Readonly<{ reference: SesxAudioReference; path: string; index: number }>> = [];
	for (const [index, { reference, sourceEnd }] of requirements.entries()) {
		const path = mediaLookupPath(reference);
		if (!path) continue;
		const result = await resolve({ sessionReadId, relativePath: path });
		if (result.status === 'found') {
			const coverage = await consume(reference, result.descriptor, index);
			if (coverage.frameCount < sourceEnd || !coverage.selectorsComplete) unresolved.push({ reference, path, index });
		} else {
			unresolved.push({ reference, path, index });
			reportUnresolved(reference, result.status);
		}
		assertReady();
	}
	if (unresolved.length) {
		const folder = await choose({ sessionReadId });
		assertReady();
		if (folder.status === 'selected') {
			for (const { reference, path, index } of unresolved) {
				const result = await resolve({
					sessionReadId, relativePath: path, mediaRootId: folder.mediaRootId, selectedMediaRootOnly: true,
				});
				if (result.status === 'found') await consume(reference, result.descriptor, index);
				else reportUnresolved(reference, result.status);
				assertReady();
			}
		}
	}
}

function mediaLookupPath(reference: SesxAudioReference): string | null {
	const relative = reference.relativePath?.replaceAll('\\', '/').split('/')
		.filter((part) => part !== '.').join('/');
	const parts = relative?.split('/') ?? [];
	if (relative && relative.length <= 4096 && parts.length <= 32 && !relative.startsWith('/')
		&& !/^[a-z]:/iu.test(relative) && !relative.includes('://')
		&& parts.every((part) => part && part.length <= 255 && part !== '.' && part !== '..'
			&& !hasControlCharacter(part))) return relative;
	const name = reference.name;
	return name && name.length <= 255 && name !== '.' && name !== '..'
		&& !/[\\/]/u.test(name) && !/^[a-z]:/iu.test(name) && !hasControlCharacter(name) ? name : null;
}

function hasControlCharacter(value: string): boolean {
	return Array.from(value).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}
