/* SPDX-License-Identifier: AGPL-3.0-only */

import { createLocalizedError } from '../../../../i18n/presentation-message.ts';
import { desktopOriginalFileFor, withDesktopOriginalReadCleanup } from '../../../desktop-original-file-port.ts';
import type { ProjectBinImportResult } from '../project-bin-types.ts';
import { normalizeProjectImportOptions, type NormalizedProjectImportOptions } from './project-import-options.ts';
import type { ProjectImportRuntime } from './project-import-runtime.ts';
import type { InterchangeOriginalChannelImport } from './interchange/import-interchange-original-channels.ts';

interface ReplacementFilePorts {
	readonly copy: ProjectImportRuntime['copy'];
	readonly isLegacyAupFile: ProjectImportRuntime['isLegacyAupFile'];
	importMediaFile(file: unknown, options: NormalizedProjectImportOptions, assertCurrent: () => void): Promise<ProjectBinImportResult | null>;
	importChannelSelection(file: unknown, options: NormalizedProjectImportOptions, assertCurrent: () => void,
		request: InterchangeOriginalChannelImport, signal: AbortSignal): Promise<ProjectBinImportResult | null>;
}

export function createProjectReplacementFileImporter({ copy, isLegacyAupFile, importMediaFile, importChannelSelection }: ReplacementFilePorts) {
	return (file: unknown, signal: AbortSignal, assertCurrent: () => void, onImported: (result: ProjectBinImportResult) => void,
		projection?: InterchangeOriginalChannelImport) => {
		const original = desktopOriginalFileFor(file);
		return withDesktopOriginalReadCleanup(original ? [{ originalFile: original }] : [], undefined, async () => {
			signal.throwIfAborted();
			const namedFile = file && typeof file === 'object' ? file as Parameters<typeof isLegacyAupFile>[0] : null;
			if (isLegacyAupFile(namedFile)) throw createLocalizedError(Error, copy, 'projectBinReplacementIncompatible');
			const options = normalizeProjectImportOptions({ destination: 'project-bin', signal }, copy.timelineFramesFinite);
			const result = projection ? await importChannelSelection(file, options, assertCurrent, projection, signal)
				: await importMediaFile(file, options, assertCurrent);
			if (result && typeof result.clipId === 'string') onImported(result);
			return result;
		});
	};
}
