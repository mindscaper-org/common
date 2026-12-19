/* SPDX-License-Identifier: AGPL-3.0-only */

import { createLocalizedError } from '../../../../../i18n/presentation-message.ts';
import { findProjectBinSource, type ProjectBinClip, type ProjectBinCopy, type ProjectBinProject } from '../../project-bin-types.ts';

export type RecoverOfflineProjectBinSources = (signal: AbortSignal, sourceIds: ReadonlySet<string>) => Promise<void>;

export function missingProjectBinSourceIds(
	project: ProjectBinProject,
	clips: readonly ProjectBinClip[],
	isSourceMissing: (sourceId: string) => boolean,
	copy: Pick<ProjectBinCopy, 'localSourcesMissing'>,
): Set<string> {
	const ids = new Set<string>();
	for (const { sourceId } of clips) {
		if (!findProjectBinSource(project, sourceId)) throw createLocalizedError(Error, copy, 'localSourcesMissing');
		if (isSourceMissing(sourceId)) ids.add(sourceId);
	}
	return ids;
}
