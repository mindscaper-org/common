/* SPDX-License-Identifier: AGPL-3.0-only */

import type { EditorTaskProgressCoordinator, EditorTaskProgressHandle } from '../../../shared/task-progress.ts';

export interface AudioEncodingProgressRange {
	readonly start: number;
	readonly end: number;
}

export const NO_AUDIO_EXPORT_PROGRESS = Object.freeze({
	setPhase: () => false,
	setCancellation: () => false,
	update: () => false,
	finish: () => false,
});

type AudioExportProgress = Pick<EditorTaskProgressHandle, 'setPhase' | 'setCancellation' | 'update' | 'finish'>;

/** Export can still publish when its foreground progress UI cannot start. */
export function beginAudioExportProgress(
	coordinator: Pick<EditorTaskProgressCoordinator, 'begin'> | null | undefined,
	label: string,
	cancel: () => void,
): AudioExportProgress {
	let progress: AudioExportProgress = NO_AUDIO_EXPORT_PROGRESS;
	try {
		progress = coordinator?.begin('export', label, 0, { key: 'rendering' }) ?? NO_AUDIO_EXPORT_PROGRESS;
		setAudioExportCancellation(progress, cancel);
		return progress;
	} catch {
		try { progress.finish(); } catch { /* The failed presentation owns no destination. */ }
		return NO_AUDIO_EXPORT_PROGRESS;
	}
}

/** Cancellation retires the foreground presentation even if an admitted write is still settling. */
export function setAudioExportCancellation(
	task: Pick<EditorTaskProgressHandle, 'finish'> & Partial<Pick<EditorTaskProgressHandle, 'setCancellation'>>,
	cancel: () => void,
): void {
	task.setCancellation?.(() => { cancel(); task.finish(); });
}

/** Final destination writes retain the foreground task's cancellation and progress. */
export function audioExportPublicationProgress(
	task: Pick<EditorTaskProgressHandle, 'setPhase' | 'update'>,
	label: string,
	signal: AbortSignal, localization?: import('../../../../../i18n/presentation-message.ts').LocalizedPresentationMessage,
) {
	task.setPhase(label, { start: 0.95, end: 1, value: 0 }, localization);
	return { signal, onProgress: (value: number): void => { task.update(value); } };
}
