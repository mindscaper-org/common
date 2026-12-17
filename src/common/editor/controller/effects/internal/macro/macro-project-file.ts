/* SPDX-License-Identifier: AGPL-3.0-only */

import type { createAudioEditorFileService } from '../../../../file-service.js';
import type { Audacity41EditorAction } from '../../../../audacity-41-editor-actions.ts';
import { isTimelineInterchangeFile } from '../../../../timeline-interchange-file.ts';

type Files = Pick<ReturnType<typeof createAudioEditorFileService>,
	'isDesktop' | 'chooseFiles' | 'withReadDescriptors' | 'browserProjectPickerAvailable' | 'chooseBrowserProjectFiles'>;
type ProjectFileStep = Extract<Audacity41EditorAction, { kind: 'project-file' }>;
interface ProjectFilesRuntime {
	readonly files: Files | undefined;
	readonly getProject: () => Readonly<{ id?: unknown }> | null;
	readonly action: (path: string) => ((...args: unknown[]) => unknown) | null;
}

export function createMacroProjectFileService(runtime: ProjectFilesRuntime) {
	const { files } = runtime;
	return {
		available(step: ProjectFileStep): boolean {
			const path = isAudacityProject(step) ? 'project.openAudacityProject' : 'project.importFiles';
			return Boolean((files?.isDesktop || files?.browserProjectPickerAvailable) && runtime.action(path)
				&& (step.mode !== 'open' || isAudacityProject(step) || runtime.action('project.create') && runtime.action('project.remove')));
		},
		async run(step: ProjectFileStep, signal: AbortSignal): Promise<void> {
			if (!files) throw new RangeError('File selection is unavailable for this macro.');
			const originalProject = runtime.getProject()?.id;
			const expectedName = step.file.split(/[/\\]/u).at(-1)!;
			const consume = async (input: readonly File[]): Promise<void> => {
				signal.throwIfAborted();
				if (runtime.getProject()?.id !== originalProject) throw new DOMException('The project changed during file selection.', 'AbortError');
				const file = input[0];
				if (!file) throw new DOMException('Macro file selection was cancelled.', 'AbortError');
				if (file.name !== expectedName) throw new RangeError(`This macro requires the file “${expectedName}”.`);
				if (isAudacityProject(step)) {
					const opened = await requiredAction('project.openAudacityProject')(file, { signal });
					if (!opened || typeof opened === 'object' && Reflect.get(opened, 'cancelled')) {
						throw new DOMException('Opening the Audacity project was cancelled.', 'AbortError');
					}
					return;
				}
				if (/\.aup(?:[34]|4unsaved)?$/iu.test(file.name) || isTimelineInterchangeFile(file.name)) {
					throw new RangeError('Choose an audio file for this macro command.');
				}
				const importFile = async () => {
					const before = runtime.getProject();
					await requiredAction('project.importFiles')([file], { destination: 'timeline', signal });
					signal.throwIfAborted();
					if (runtime.getProject() === before) throw new Error('The macro could not import the media file.');
				};
				if (step.mode === 'import') { await importFile(); return; }
				if (file.size === 0) throw new RangeError('The selected media file is empty.');
				const id = await requiredAction('project.create')({ title: file.name.replace(/\.[^.]+$/u, '') || file.name });
				const project = runtime.getProject();
				if (!project || project.id !== id) throw new DOMException('The project changed before the file could be opened.', 'AbortError');
				try {
					signal.throwIfAborted();
					await importFile();
				} finally {
					// A successful import publishes a new immutable project. Retire only the unused project we made.
					if (runtime.getProject() === project) await requiredAction('project.remove')(id, { project, restoreProjectId: originalProject });
				}
				if (runtime.getProject()?.id !== id) throw new Error('The macro could not open the media file.');
			};
			if (files.isDesktop) {
				const selected = await files.chooseFiles({ purpose: isAudacityProject(step) ? 'project' : 'media', multiple: false });
				await files.withReadDescriptors(selected, { signal }, consume);
			} else {
				await consume(await files.chooseBrowserProjectFiles());
			}
		},
	};

	function requiredAction(path: string) {
		const action = runtime.action(path);
		if (!action) throw new RangeError(`The Audacity macro requires ${path}.`);
		return action;
	}
}

function isAudacityProject(step: ProjectFileStep): boolean {
	return step.mode === 'open' && /\.aup(?:[34]|4unsaved)$/iu.test(step.file);
}
