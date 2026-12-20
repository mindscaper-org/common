/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	linkedOriginalLocatorReferencesFromImportOptions,
	normalizeProjectImportOptions,
	normalizeProjectImportTimelineStartFrame,
} from './project-import-options.ts';
import { setLocalizedStatus } from '../../../../i18n/presentation-message.ts';

import type { ProjectImportRuntime } from './project-import-runtime.ts';
import type { createProjectImportServiceRuntime } from './project-import-service-runtime.ts';

export type { ProjectImportRuntime } from './project-import-runtime.ts';

type ProjectImportServiceRuntime = ReturnType<typeof createProjectImportServiceRuntime>;
type ImportFilesArguments = Parameters<ProjectImportServiceRuntime['importFiles']>;

export type ProjectImportServiceRuntimeLoader = () => Promise<Readonly<{
	createProjectImportServiceRuntime: typeof createProjectImportServiceRuntime;
}>>;

const loadProjectImportServiceRuntime: ProjectImportServiceRuntimeLoader = () => (
	import('./project-import-service-runtime.ts')
);

/** Keep option normalization synchronous while deferring import execution until first use. */
export function createProjectImportService(
	runtime: ProjectImportRuntime,
	loadRuntime: ProjectImportServiceRuntimeLoader = loadProjectImportServiceRuntime,
) {
	let servicePromise: Promise<ProjectImportServiceRuntime> | null = null;
	/** Pin the destination before first-use loading yields to a project switch. */
	const captureDestination = () => {
		const hasProjectIdentity = typeof runtime.getProject === 'function';
		const projectId = hasProjectIdentity ? runtime.getProject()?.id ?? null : null;
		const token = hasProjectIdentity && projectId !== null
			&& typeof runtime.captureProject === 'function'
			&& typeof runtime.assertProject === 'function'
			? runtime.captureProject() : null;
		return () => {
			try { if (token !== null) runtime.assertProject(token); }
			catch (error) { throw new Error('The project changed during audio import.', { cause: error }); }
			if (hasProjectIdentity && (runtime.getProject()?.id ?? null) !== projectId) {
				throw new Error('The project changed during audio import.');
			}
		};
	};
	const service = () => {
		servicePromise ??= loadRuntime().then(({ createProjectImportServiceRuntime: createRuntime }) => (
			createRuntime(runtime)
		)).catch((error: unknown) => { servicePromise = null; throw error; });
		return servicePromise;
	};
	async function runWithImportRuntime<Result>(
		assertDestinationCurrent: (() => void) | null,
		options: unknown,
		importMedia: (loaded: ProjectImportServiceRuntime) => Promise<Result>,
	): Promise<Result> {
		let loaded: ProjectImportServiceRuntime;
		try {
			loaded = await service();
			assertDestinationCurrent?.();
		} catch (error) {
			const references = linkedOriginalLocatorReferencesFromImportOptions(options);
			if (!references.length) throw error;
			const { linkedImportErrorAfterRelease, releaseUnusedLinkedImportLocator } = await import('./linked-media/linked-import-locator-release.ts');
			throw await linkedImportErrorAfterRelease(error, references,
				reference => releaseUnusedLinkedImportLocator(runtime.store, reference),
				'Import startup and linked-original locator cleanup both failed.');
		}
		return importMedia(loaded);
	}
	const importFile: ProjectImportServiceRuntime['importFile'] = async (
		file, options, assertRequestedProjectCurrent,
	) => {
		const assertDestinationCurrent = captureDestination();
		return runWithImportRuntime(assertDestinationCurrent, options, loaded => loaded.importFile(file, options, () => {
			assertDestinationCurrent();
			assertRequestedProjectCurrent?.();
		}));
	};
	const importFiles = async (
		fileList: ImportFilesArguments[0],
		requestedOptions?: ImportFilesArguments[1],
	) => {
		const files = [...(fileList || [])];
		const assertDestinationCurrent = files.length ? captureDestination() : null;
		if (files.length && !runtime.editingBlocked()) {
			setLocalizedStatus(runtime.setStatus, runtime.copy, 'importing');
		}
		return runWithImportRuntime(assertDestinationCurrent, requestedOptions,
			loaded => loaded.importFiles(files, requestedOptions, true, assertDestinationCurrent ?? undefined));
	};
	const importReplacementFile = async (
		file: unknown, signal: AbortSignal, onImported: Parameters<ProjectImportServiceRuntime['importReplacementFile']>[3],
		projection?: Parameters<ProjectImportServiceRuntime['importReplacementFile']>[4],
	) => {
		const assertDestinationCurrent = captureDestination();
		const loaded = await service();
		assertDestinationCurrent();
		return loaded.importReplacementFile(file, signal, assertDestinationCurrent, onImported, projection);
	};
	return Object.freeze({
		importFile,
		importFiles,
		importReplacementFile,
		normalizeImportOptions: (value: unknown = {}) => (
			normalizeProjectImportOptions(value, runtime.copy.timelineFramesFinite)
		),
		normalizeImportTimelineStartFrame: (value: unknown) => (
			normalizeProjectImportTimelineStartFrame(value, runtime.copy.timelineFramesFinite)
		),
	});
}
