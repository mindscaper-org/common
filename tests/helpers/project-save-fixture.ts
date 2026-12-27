/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	createProjectSaveService,
	type ProjectSaveServiceDependencies,
	type ProjectSaveState,
} from '../../src/common/editor/controller/document/project-save-service.ts';

export interface Project { readonly id: string; readonly revision: number }

export function projectSaveFixture(overrides: Partial<ProjectSaveServiceDependencies<Project>> = {}) {
	let project: Project = { id: 'project', revision: 0 };
	let nextTimer = 0;
	let clones = 0;
	const timers = new Map<number, () => void>();
	const writes: Project[] = [];
	const errors: unknown[] = [];
	const publications: string[] = [];
	const state: ProjectSaveState<Project> = {
		autosaveTimer: 0, saveGeneration: 0, pendingSaveSnapshots: new Set(),
		saveQueue: Promise.resolve(),
	};
	const service = createProjectSaveService({
		state, getProject: () => project, hasHistory: () => true, isReadOnly: () => false,
		cloneProject: (value) => { clones += 1; return { ...value }; },
		admitProjectPublication: async () => undefined,
		saveProject: async (value) => { writes.push(value); },
		persistActiveProjectId: async () => undefined,
		isCurrentProject: (id) => project.id === id, hasSessionTab: () => true,
		markProjectSaved: () => undefined,
		publish: (saveState) => { publications.push(saveState); },
		garbageCollect: async () => undefined, refreshStorageUsage: async () => undefined,
		handleError: (error) => { errors.push(error); },
		scheduleTimer: (callback) => { timers.set(++nextTimer, callback); return nextTimer; },
		clearTimer: (handle) => { timers.delete(handle); },
		...overrides,
	});
	return {
		service, state, writes, errors, publications,
		get clones() { return clones; },
		setProject(value: Project) { project = value; },
		fire() {
			const callbacks = [...timers.values()];
			timers.clear();
			for (const callback of callbacks) callback();
		},
	};
}
