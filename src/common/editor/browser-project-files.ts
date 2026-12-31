/* SPDX-License-Identifier: AGPL-3.0-only */
import { rememberBrowserProjectHandle } from './file-save-stream.ts';
import { isScapeProjectFile } from './scape-project-format.ts';

interface BrowserProjectHandle {
	getFile(): Promise<File>;
	createWritable?: unknown;
	requestPermission?(options: { mode: 'readwrite' }): Promise<string>;
}
export async function readBrowserProjectFiles(handles: readonly BrowserProjectHandle[]): Promise<File[]> {
	const files: File[] = [];
	for (const handle of handles) {
		const file = await handle.getFile();
		if (isScapeProjectFile(file) && await canSaveBrowserProject(handle)) {
			rememberBrowserProjectHandle(file, handle);
		}
		files.push(file);
	}
	return files;
}

async function canSaveBrowserProject(handle: BrowserProjectHandle) {
	if (typeof handle.createWritable !== 'function') return false;
	try { return !handle.requestPermission || await handle.requestPermission({ mode: 'readwrite' }) === 'granted'; }
	catch { return false; }
}
