/* SPDX-License-Identifier: AGPL-3.0-only */

import { mkdtempSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function createTestTempDirectory(
	context: { after(cleanup: () => Promise<void>): void },
	prefix: string,
): Promise<string> {
	const directory = await allocateTestTempDirectory(prefix);
	context.after(() => removeTempDirectory(directory));
	return directory;
}

export async function withTestTempDirectory<Value>(
	prefix: string,
	useDirectory: (directory: string) => Value | Promise<Value>,
): Promise<Value> {
	const directory = await allocateTestTempDirectory(prefix);
	try {
		return await useDirectory(directory);
	} finally {
		await removeTempDirectory(directory);
	}
}

/** Create a fixture directory whose lifetime the caller manages. */
export function allocateTestTempDirectory(prefix: string): Promise<string> {
	return mkdtemp(join(tmpdir(), prefix));
}

/** Create a fixture directory for a caller that owns synchronous cleanup. */
export function allocateTestTempDirectorySync(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function removeTempDirectory(directory: string): Promise<void> {
	return rm(directory, { recursive: true, force: true });
}
