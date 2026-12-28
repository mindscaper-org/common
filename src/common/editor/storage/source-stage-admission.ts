/* SPDX-License-Identifier: AGPL-3.0-only */

import { MediaAssetCleanupError } from './media-asset-cleanup-error.ts';
import type { MediaAssetStagingLease, MediaAssetStagingRepository } from './media-asset-staging-repository.ts';
import type { StorageRecord } from './media-records.ts';
import type { OpfsRepository } from './opfs-repository.ts';
import { browserFileStorageFailure } from '../web-file-limit-failure.ts';
import { cleanupFailure, createId } from './source-write-common.ts';

const localOperations = new Map<string, Promise<void>>();

/** A discard cannot prove absence while a writer is still opening the same stage. */
export async function withSourceStageOperation<Result>(sourceToken: string, operation: () => Promise<Result>): Promise<Result> {
	const locks = globalThis.origin === 'null' ? undefined : globalThis.navigator?.locks;
	if (locks) return locks.request(`scape:source-stage:${sourceToken}`, operation);
	const previous = localOperations.get(sourceToken) ?? Promise.resolve();
	const current = previous.then(operation);
	const settled = current.then(() => undefined, () => undefined);
	localOperations.set(sourceToken, settled);
	try { return await current; }
	finally { if (localOperations.get(sourceToken) === settled) localOperations.delete(sourceToken); }
}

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
