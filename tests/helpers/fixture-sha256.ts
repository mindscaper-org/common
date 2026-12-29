/* SPDX-License-Identifier: AGPL-3.0-only */

import { createHash } from 'node:crypto';

export function fixtureSha256(data: string | NodeJS.ArrayBufferView): string {
	return createHash('sha256').update(data).digest('hex');
}
