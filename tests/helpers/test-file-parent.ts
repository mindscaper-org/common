/* SPDX-License-Identifier: AGPL-3.0-only */

import { mkdirSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export function ensureTestFileParent(file: string) {
	return mkdir(dirname(file), { recursive: true });
}

export function ensureTestFileParentSync(file: string) {
	return mkdirSync(dirname(file), { recursive: true });
}
