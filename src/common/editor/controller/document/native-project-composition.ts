import { bindProjectFileSaving, type ProjectFileSavingRuntime } from './project-file-saving-composition.ts';
import { beginNativeScapeExport, publishNativeScape } from './internal/native-project/native-scape-save.ts';
/* SPDX-License-Identifier: AGPL-3.0-only */

import { withProjectFileExtension } from '../../../project-file-extensions.ts';
import { createStableId } from '../../project.js';
import { SCAPE_MIME_TYPE } from '../../scape-project-format.ts';
import { loadStoredSourceChannels } from '../../clip-time-pitch-cache-channels.js';
import { applicationVersion } from '../../application-version.ts';
import { ensureAup3FileName, ensureAup4FileName, normalizeAup4CompatibilityReport } from '../shared/app-helpers.ts';
import type { ProjectSchemaFamily } from '../../project-schema-identity.ts';
import { deferredArchiveRuntime } from './deferred-archive-runtime.ts';
import { createNativeProjectService, type NativeProjectServiceRuntime } from './native-project-service.ts';
import type { EditorTaskProgressCoordinator } from '../shared/task-progress.ts';
import { SOURCE_CHUNK_FRAMES, sourcePcmBytes } from '../source/source-audio.ts';

type DefaultPort =
	| 'createStableId' | 'ensureAup3FileName' | 'ensureAup4FileName' | 'ensureProjectFileName' | 'sourcePcmBytes'
	| 'loadStoredSourceChannels' | 'requestAup3FileHandle' | 'requestAup4FileHandle'
	| 'saveAup3Result' | 'saveAup4Result' | 'createAup4Client'
	| 'normalizeCompatibilityReport' | 'sourceChunkFrames'
	| 'scapeMimeType' | 'applicationVersion';

export type NativeProjectCompositionDependencies = Omit<NativeProjectServiceRuntime, DefaultPort | 'taskProgress' | 'copy' | 'copyFutureScapeArchive'> & Readonly<{
	currentProjectSchemaFamily: ProjectSchemaFamily;
	fileSaving?: ProjectFileSavingRuntime;
	copyFutureScapeArchive?: NativeProjectServiceRuntime['copyFutureScapeArchive'];
	taskProgress: EditorTaskProgressCoordinator;
	copy: NativeProjectServiceRuntime['copy'] & Readonly<{ projectSaving: string }>;
}>;

/** Bind shared archive machinery once; product-specific publication remains injected. */
export function createNativeProjectComposition(dependencies: NativeProjectCompositionDependencies) {
	const service = createNativeProjectService({
		...dependencies,
		onScapeOpened: (project, input) => saving.opened(project, input),
		prepareScapeAssociation: (id) => saving.prepareAssociation(id),
		onScapeSaved: (project, result, confirmAssociation) => saving.saved(project, result, confirmAssociation),
		releaseScapeCopyTarget: result => saving.service.releaseCopyTarget(result),
		copyFutureScapeArchive: dependencies.copyFutureScapeArchive ?? ((input, write, options) => (
			deferredArchiveRuntime.copyFutureScapeArchive(input, write, {
				...options, currentProjectSchemaFamily: dependencies.currentProjectSchemaFamily,
			})
		)),
		createStableId, ensureAup3FileName, ensureAup4FileName, ensureProjectFileName: withProjectFileExtension,
		sourcePcmBytes, loadStoredSourceChannels,
		requestAup4FileHandle: deferredArchiveRuntime.requestAup4FileHandle,
		requestAup3FileHandle: deferredArchiveRuntime.requestAup3FileHandle,
		saveAup4Result: deferredArchiveRuntime.saveAup4Result,
		saveAup3Result: deferredArchiveRuntime.saveAup3Result,
		createAup4Client: deferredArchiveRuntime.createAup4Client,
		normalizeCompatibilityReport: normalizeAup4CompatibilityReport,
		sourceChunkFrames: SOURCE_CHUNK_FRAMES, scapeMimeType: SCAPE_MIME_TYPE,
		applicationVersion: applicationVersion(),
	});
	const saving = bindProjectFileSaving({
		runtime: dependencies.fileSaving, fileService: dependencies.fileService, copy: dependencies.copy, setStatus: dependencies.setStatus,
		getProject: dependencies.getProject, flush: () => dependencies.flushProject({ prepareCurrentSnapshot: true, preparationPurpose: 'scape-save' }),
		write: async (project, target, assertWritable) => {
			const runtime = { ...dependencies, ensureProjectFileName: withProjectFileExtension, scapeMimeType: SCAPE_MIME_TYPE };
			const task = dependencies.lifetime.startTask('project-file-save');
			try {
				const assertCurrent = () => { task.assertCurrent(); assertWritable(); };
				const { fileName, prepared } = await beginNativeScapeExport(runtime, {
					project, options: { saveTarget: target }, signal: task.signal, assertCurrent,
				});
				if (prepared.mode === 'cancelled') return { cancelled: true };
				return (await publishNativeScape(runtime, {
					project, fileName, prepared, signal: task.signal,
					assertReadyToCommit: assertCurrent,
				})).saved;
			} finally { task.finish(); }
		},
	});
	const fileSaving = dependencies.fileSaving;
	if (fileSaving) {
		const unsubscribeArchives = fileSaving.subscribe(() => { void service.retireClosedScapeArchives().catch(fileSaving.handleError); });
		fileSaving.signal.addEventListener('abort', unsubscribeArchives, { once: true });
	}
	const { taskProgress, copy } = dependencies;
	const openAudacityProject = (...args: Parameters<typeof service.openAudacityProject>) => (
		taskProgress.run('project-io', copy.importing, () => service.openAudacityProject(...args), undefined, { key: "importing" })
	);
	return Object.freeze({
		...service, openAudacityProject, openAup4: openAudacityProject,
		openInterchange: (...args: Parameters<typeof service.openInterchange>) => (
			taskProgress.run('project-io', copy.importing, () => service.openInterchange(...args), undefined, { key: 'importing' })
		),
		openDawproject: (...args: Parameters<typeof service.openDawproject>) => (
			taskProgress.run('project-io', copy.importing, () => service.openDawproject(...args), undefined, { key: 'importing' })
		),
		openSesx: (...args: Parameters<typeof service.openSesx>) => (
			taskProgress.run('project-io', copy.importing, () => service.openSesx(...args), undefined, { key: 'importing' })
		),
		saveDawproject: (...args: Parameters<typeof service.saveDawproject>) => (
			taskProgress.run('project-io', copy.dawprojectSaving ?? copy.projectSaving, () => service.saveDawproject(...args), undefined, { key: 'dawprojectSaving' })
		),
		saveProjectFile: saving.service.save, hasCurrentScapeFile: saving.service.hasCurrentScapeFile, prepareFileClose: saving.service.prepareClose,
		openScape: (...args: Parameters<typeof service.openScape>) => (
			taskProgress.run('project-io', copy.importing, () => service.openScape(...args), undefined, { key: "importing" })
		),
		saveScape: (...args: Parameters<typeof service.saveScape>) => (
			taskProgress.run('project-io', copy.projectSaving, () => service.saveScape(...args), undefined, { key: "projectSaving" })
		),
		saveAup4: (...args: Parameters<typeof service.saveAup4>) => (
			taskProgress.run('project-io', copy.aup4Saving, () => service.saveAup4(...args), undefined, { key: "aup4Saving" })
		),
		saveAup3: (...args: Parameters<typeof service.saveAup3>) => (
			taskProgress.run('project-io', copy.aup3Saving, () => service.saveAup3(...args), undefined, { key: "aup3Saving" })
		),
	});
}
