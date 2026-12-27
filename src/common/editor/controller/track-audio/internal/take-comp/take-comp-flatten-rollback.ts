/* SPDX-License-Identifier: AGPL-3.0-only */

import type { DerivedSourceRecord } from '../../track-domain-types.ts';
import type { DerivedSourceService } from '../derived-audio/derived-source-service.ts';

export async function rollbackTakeCompSource(
	derivedSources: Pick<DerivedSourceService, 'rollbackDerivedSources'>,
	record: Pick<DerivedSourceRecord, 'source'>,
	cause: unknown,
): Promise<void> {
	const failures = [cause];
	try {
		await derivedSources.rollbackDerivedSources([record]);
	} catch (cleanupError) {
		failures.push(cleanupError);
	}
	if (failures.length > 1) throw new AggregateError(failures, 'Take flattening and source cleanup both failed.', { cause });
}
