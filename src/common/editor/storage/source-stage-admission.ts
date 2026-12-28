/* SPDX-License-Identifier: AGPL-3.0-only */

import { MediaAssetCleanupError } from './media-asset-cleanup-error.ts';
import { withSourceStageOperation, type MediaAssetStagingLease, type MediaAssetStagingRepository } from './media-asset-staging-repository.ts';
import type { StorageRecord } from './media-records.ts';
import type { OpfsRepository } from './opfs-repository.ts';
import { browserFileStorageFailure } from '../web-file-limit-failure.ts';
import { cleanupFailure, createId } from './source-write-common.ts';

export function admitSourceStage(
	{ opfs, staging }: { readonly opfs: OpfsRepository; readonly staging: MediaAssetStagingRepository },
	database: IDBDatabase | null, sourceToken: string, metadata: StorageRecord, checkPublished: boolean,
) {
	return withSourceStageOperation(sourceToken, async () => {
		const admission: { pathStage?: MediaAssetStagingLease } = {};
		const acquire = (identity: Parameters<MediaAssetStagingRepository['acquire']>[1]) => (
			staging.acquire(sourceToken, identity, database, { checkPublished })
		);
		// A physical filename belongs to one admission, even if a receipt is reused.
		const writer = await opfs.createPcmWriter(createId('source-pcm'), metadata, async (path) => {
			admission.pathStage = await acquire({ path });
		}).catch(async (error: unknown) => {
			if (!admission.pathStage) throw error;
			const failure = browserFileStorageFailure('OPFS audio source admission', error);
			if (!MediaAssetCleanupError.is(error)) {
				try { await admission.pathStage.release(); }
				catch (cleanup) { throw cleanupFailure(failure, cleanup); }
			}
			throw failure;
		});
		if (writer && admission.pathStage) return { writer, stage: admission.pathStage };
		await admission.pathStage?.release();
		const stage = await acquire({ mediaChunkToken: sourceToken });
		return { writer: null, stage };
	});
}
