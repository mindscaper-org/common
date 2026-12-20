/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortableRead } from '../../../../foundation/abort-race.ts';
import { isSliceableFile, type WavContainerSignature } from '../../../wav-import-io.ts';

type WavFilePredicate = (file: unknown) => boolean;
type WavInspector<Result> = (file: unknown, options?: Readonly<{ signal?: AbortSignal }>) => Promise<Result>;

export async function inspectWavForImport<Result>(
	file: unknown,
	isWavFile: WavFilePredicate,
	inspectWav: WavInspector<Result>,
	signature: WavContainerSignature,
	signal?: AbortSignal,
): Promise<Result | null> {
	signal?.throwIfAborted();
	if (!isSliceableFile(file) || (!signature && !isWavFile(file))) return null;
	try {
		return await raceAbortableRead(() => inspectWav(file, { signal }), signal);
	} catch (error) {
		signal?.throwIfAborted();
		if (signature === 'RF64' || signature === 'BW64') throw error;
		return null;
	}
}
