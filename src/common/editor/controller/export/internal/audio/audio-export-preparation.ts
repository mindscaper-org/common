/* SPDX-License-Identifier: AGPL-3.0-only */

import { createLocalizedError } from '../../../../../i18n/presentation-message.ts';
import { EDITOR_PROJECT_TASK_SCOPE, isCurrentAssertion } from '../../../shared/lifecycle.ts';
import { sd2ExportTransportSettings } from '../direct/direct-sd2-export.ts';
import type { ExportServiceRuntime } from '../export-service.ts';
import { beginExportTask, type ExportTaskOperation } from '../export-task-lifecycle.ts';
import { admitAudioExportDelivery, type AudioExportAdmission } from './audio-export-delivery-admission.ts';

type SourceReadAuthority = Pick<ExportTaskOperation, 'signal' | 'assertCurrent'>;

async function recoverAudioExportSources(
	runtime: ExportServiceRuntime,
	admission: AudioExportAdmission,
	authority: SourceReadAuthority,
): Promise<void> {
	if (!admission.localSourcesMissing || !admission.sourceInventory) return;
	const recover = runtime.recoverOfflineTimelineSources;
	if (recover) {
		const assertCurrent = () => {
			authority.assertCurrent();
			if (runtime.getProject() !== admission.canonicalProject) {
				throw new DOMException('The project changed during export source recovery.', 'AbortError');
			}
		};
		assertCurrent();
		const sourceIds = new Set<string>();
		for (const { sourceId } of admission.sourceInventory.clips ?? []) {
			if (typeof sourceId === 'string') sourceIds.add(sourceId);
		}
		await recover(authority.signal, sourceIds);
		assertCurrent();
		if (!runtime.hasMissingTimelineSources(admission.sourceInventory)) return;
	}
	throw createLocalizedError(Error, runtime.copy, 'localSourcesMissing');
}

/** Capture the project, projection and verified source inventory before touching a destination. */
export async function prepareAudioExport(
	runtime: ExportServiceRuntime,
	requestedSettings: Parameters<typeof sd2ExportTransportSettings>[0] | null,
	executionOwner: 'direct' | 'persistent',
): Promise<Readonly<{ admission: AudioExportAdmission; exportOperation: ExportTaskOperation }> | null> {
	const { state, lifetime, projectGeneration, throwIfAborted, abortError, toggleExport, fileService } = runtime;
	const generation = state.exportGeneration;
	if (typeof runtime.prepareProjectForExport === 'function') {
		const token = projectGeneration.capture();
		await runtime.prepareProjectForExport('audio-export');
		if (!isCurrentAssertion(() => projectGeneration.assertCurrent(token))) return null;
	}
	if (state.exportAbort || state.exportGeneration !== generation || state.disposed) return null;
	let admission: AudioExportAdmission;
	try {
		admission = admitAudioExportDelivery(runtime, sd2ExportTransportSettings(requestedSettings ?? {}, fileService.isDesktop === true && executionOwner === 'direct'));
	} catch (error) {
		runtime.handleError(error);
		return null;
	}
	if (!admission.hasMaterial) return null;
	const exportOperation = beginExportTask({
		state, lifetime, projectGeneration, projectId: admission.canonicalProject.id, throwIfAborted, abortError, toggleExport,
	});
	try {
		if (admission.localSourcesMissing) await recoverAudioExportSources(runtime, admission, exportOperation);
		exportOperation.assertCurrent();
		return { admission, exportOperation };
	} catch (error) {
		const current = isCurrentAssertion(exportOperation.assertCurrent);
		exportOperation.finish();
		if (!current || (error instanceof Error && error.name === 'AbortError')) return null;
		throw error;
	}
}

export async function verifyAudioDeliveryPlanSources(
	runtime: ExportServiceRuntime, admission: AudioExportAdmission,
): Promise<void> {
	if (!admission.localSourcesMissing) return;
	const token = runtime.projectGeneration.capture(admission.canonicalProject.id);
	const task = runtime.lifetime.startTask(runtime.createStableId('audio-plan-sources'), { scope: EDITOR_PROJECT_TASK_SCOPE });
	const assertCurrent = () => {
		task.assertCurrent();
		runtime.projectGeneration.assertCurrent(token);
	};
	try { await recoverAudioExportSources(runtime, admission, { signal: task.signal, assertCurrent }); }
	finally { task.finish(); }
}
