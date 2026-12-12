/* SPDX-License-Identifier: AGPL-3.0-only */

interface WorkspaceFileChoiceRuntime {
	getProjectId(): string | null;
	getProjectSessionKey?(): string;
	subscribeProject?(listener: () => void): (() => void) | undefined;
	readonly fileService: Readonly<{
		chooseFiles(request: Readonly<{ purpose: string; multiple: boolean }>): PromiseLike<readonly unknown[]>;
		withReadDescriptors(
			descriptors: readonly unknown[],
			request: Readonly<{ signal?: AbortSignal }>,
			consume: (files: readonly File[]) => Promise<number>,
		): PromiseLike<number>;
	}>;
	openProjectDescriptor?(descriptor: unknown): PromiseLike<unknown> | unknown;
	importFiles(files: readonly File[], options: Readonly<Record<string, unknown>>): PromiseLike<unknown> | unknown;
}

/** Keep a selected media handoff within the project that opened its chooser. */
export async function openDesktopWorkspaceFiles(
	runtime: WorkspaceFileChoiceRuntime,
	purpose: string,
	multiple = false,
	importOptions: Readonly<Record<string, unknown>> = {},
): Promise<number> {
	const projectSessionKey = () => runtime.getProjectSessionKey?.() ?? runtime.getProjectId();
	const sessionKey = projectSessionKey();
	const descriptors = await runtime.fileService.chooseFiles({ purpose, multiple });
	if (purpose === 'project' || purpose === 'scape') {
		const openProject = runtime.openProjectDescriptor;
		if (!openProject) throw new Error('Project file choices require a project opener.');
		for (const descriptor of descriptors) await openProject(descriptor);
		return descriptors.length;
	}
	const readOwner = new AbortController();
	const retired = new DOMException('The project changed before the desktop files could be read.', 'AbortError');
	const retireIfStale = () => { if (projectSessionKey() !== sessionKey) readOwner.abort(retired); };
	let unsubscribe = runtime.subscribeProject?.(retireIfStale);
	const stopWatching = () => { const stop = unsubscribe; unsubscribe = undefined; stop?.(); };
	try {
		retireIfStale();
		return await runtime.fileService.withReadDescriptors(descriptors, { signal: readOwner.signal }, async files => {
			retireIfStale();
			stopWatching();
			readOwner.signal.throwIfAborted();
			if (files.length) await runtime.importFiles(files, importOptions);
			return files.length;
		});
	} catch (error) {
		if (error === retired) return 0;
		throw error;
	} finally { stopWatching(); }
}
