/* SPDX-License-Identifier: AGPL-3.0-only */
import { useCallback } from 'react';
import { useDesktopRecentScapeFiles } from './useDesktopRecentScapeFiles.ts';
import { withDesktopProjectReadDescriptor } from './desktop-project-file-routing.ts';
import { useWorkspaceFileAdmission } from './workspace-file-admission.ts';
import { useSesxBrowserMediaDecision } from './useSesxBrowserMediaDecision.ts';
import { openWorkspaceProjectFile } from './open-workspace-project-file.ts';
import { openDesktopWorkspaceFiles } from './desktop-workspace-file-choice.ts';
import { useLaunchedFileImports } from './useLaunchedFileImports.ts';
import { importWorkspaceRoutedFiles } from './import-workspace-routed-files.ts';

export function useWorkspaceProjectFiles({ controller, fileService, requestScapeOpenDecision, currentProjectSession,
	legacyProjectSelection, requestCueImport, projectBinEffectivelyOpen, onError }) {
	const recentScapeFiles = useDesktopRecentScapeFiles(fileService.scapeFiles);
	const openScapeProjectFile = useCallback(async (file, options) => {
		const result = await controller.actions.project.openScapeFile(file, requestScapeOpenDecision, options);
		if (result && typeof result === 'object' && result.cancelled !== true) await fileService.scapeFiles?.remember(file, true);
		return result;
	}, [controller, fileService, requestScapeOpenDecision]);
	const sesxBrowserMedia = useSesxBrowserMediaDecision(currentProjectSession);
	const { request: requestSesxMedia } = sesxBrowserMedia;
	const openProjectFile = useCallback((file, sesxOptions) => openWorkspaceProjectFile(
		controller, file, openScapeProjectFile, legacyProjectSelection.choose,
		(cueFile, prepareProject) => requestCueImport(cueFile, currentProjectSession(), prepareProject),
		!fileService.isDesktop ? { ...sesxOptions, requestBrowserMedia: requestSesxMedia } : sesxOptions,
	), [controller, currentProjectSession, fileService.isDesktop, legacyProjectSelection, openScapeProjectFile, requestCueImport, requestSesxMedia]);
	const admitFileChoice = useWorkspaceFileAdmission(controller);
	const openChosenProjectFile = useCallback(async file => {
		await admitFileChoice();
		return openProjectFile(file);
	}, [admitFileChoice, openProjectFile]);
	const openDesktopProjectDescriptor = useCallback((descriptor, admit, recoverOnly = false) => withDesktopProjectReadDescriptor(
		fileService,
		descriptor,
		{ openMaterialized: openProjectFile, openScape: (file) => openScapeProjectFile(file, { recoverOnly }) },
		admit,
	), [fileService, openProjectFile, openScapeProjectFile]);
	const openScapeReference = useCallback(async (id) => {
		const file = await fileService.scapeFiles?.open(id, true);
		if (!file) throw new Error('The project file is unavailable.');
		return await openDesktopProjectDescriptor(file.descriptor, admitFileChoice);
	}, [admitFileChoice, fileService, openDesktopProjectDescriptor]);
	const importRoutedFiles = useCallback((files, importOptions = {}) => importWorkspaceRoutedFiles({
		controller, files, importOptions, openProjectFile,
		projectBinVisible: projectBinEffectivelyOpen, requestCueImport: (file, program) => requestCueImport(file, currentProjectSession(), undefined, program),
	}), [controller, currentProjectSession, openProjectFile, projectBinEffectivelyOpen, requestCueImport]);
	useLaunchedFileImports({
		controller, importFiles: importRoutedFiles, onError, desktop: fileService.isDesktop,
	});
	const openDesktopFiles = useCallback((purpose, multiple = false, importOptions = {}) => openDesktopWorkspaceFiles({
		getProjectId: () => controller.getSnapshot().project?.id ?? null,
		getProjectSessionKey: currentProjectSession,
		subscribeProject: listener => controller.subscribe?.(listener),
		fileService, importFiles: importRoutedFiles, openProjectDescriptor: descriptor => openDesktopProjectDescriptor(descriptor, admitFileChoice, importOptions.recoverScape === true),
	}, purpose, multiple, importOptions), [admitFileChoice, controller, currentProjectSession, fileService, importRoutedFiles, openDesktopProjectDescriptor]);
	return { recentScapeFiles, openScapeReference, openChosenProjectFile, openDesktopFiles, importRoutedFiles, openDesktopProjectDescriptor, sesxBrowserMedia };
}
