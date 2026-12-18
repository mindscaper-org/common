/* SPDX-License-Identifier: AGPL-3.0-only */

import { mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';

interface PrivateRegistryWriteOptions {
	readonly temporaryToken: () => string;
	readonly syncContents?: boolean;
}

/** Publish a small private registry through a sibling stage owned by this write. */
export async function writePrivateRegistryFile(
	path: string,
	body: Uint8Array | string,
	options: PrivateRegistryWriteOptions,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const staged = await openStagingFile(path, options.temporaryToken);
	let handle: FileHandle | null = staged.handle;
	let published = false;
	try {
		await handle.writeFile(body);
		if (options.syncContents) await handle.sync();
		await handle.close();
		handle = null;
		await rename(staged.path, path);
		published = true;
	} finally {
		await handle?.close().catch(() => undefined);
		if (!published) await rm(staged.path, { force: true }).catch(() => undefined);
	}
}

async function openStagingFile(
	destination: string, temporaryToken: () => string,
): Promise<Readonly<{ path: string; handle: FileHandle }>> {
	const candidate = `${destination}.${temporaryToken()}.tmp`;
	try {
		return { path: candidate, handle: await open(candidate, 'wx', 0o600) };
	} catch (error) {
		if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'EEXIST') throw error;
	}
	const replacement = `${destination}.${temporaryToken()}.tmp`;
	return { path: replacement, handle: await open(replacement, 'wx', 0o600) };
}
