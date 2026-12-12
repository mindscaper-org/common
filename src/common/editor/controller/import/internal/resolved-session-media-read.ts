/* SPDX-License-Identifier: AGPL-3.0-only */

import type { NativeProjectFileService, NativeSesxReadDescriptor } from '../../document/native-project-types.ts';

/** The session resolver owns its returned grant until an active read takes custody. */
export async function readResolvedSessionMedia<Result>(
	files: Pick<NativeProjectFileService, 'releaseRead'>,
	descriptor: NativeSesxReadDescriptor,
	assertCurrent: () => void,
	read: () => Promise<Result>,
): Promise<Result> {
	try { assertCurrent(); }
	catch (error) {
		try { await files.releaseRead?.(descriptor.id); }
		catch (cleanupError) {
			throw new AggregateError([error, cleanupError], 'Session media import and unused read cleanup both failed.', { cause: cleanupError });
		}
		throw error;
	}
	return read();
}
