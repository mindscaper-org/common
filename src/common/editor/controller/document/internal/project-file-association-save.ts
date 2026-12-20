/* SPDX-License-Identifier: AGPL-3.0-only */

import { createStableId } from '../../../stable-id.js';
import type { KeyValueRepository } from '../../../storage/key-value-repository.ts';
import { setLocalizedStatus } from '../../../../i18n/presentation-message.ts';
import type { NativeProjectServiceRuntime } from '../native-project-types.ts';

export type ProjectFileAssociationSettings = Pick<KeyValueRepository, 'get' | 'put' | 'deleteIfCurrent'>;
export type ConfirmProjectFileAssociation = () => Promise<boolean>;

const settingKey = (projectId: string): string => `project-file-association-pending:${projectId}`;

/** A pending Save As must not restore the former file as a writer after restart. */
export async function beginProjectFileAssociation(
	settings: ProjectFileAssociationSettings,
	projectId: string,
): Promise<ConfirmProjectFileAssociation> {
	const key = settingKey(projectId);
	const pending = createStableId('project-file-association');
	await settings.put(key, pending);
	return () => settings.deleteIfCurrent(key, pending);
}

export async function pendingProjectFileAssociation(
	settings: ProjectFileAssociationSettings,
	projectId: string,
): Promise<ConfirmProjectFileAssociation | undefined> {
	const key = settingKey(projectId);
	const pending = await settings.get(key);
	return pending === undefined ? undefined : () => settings.deleteIfCurrent(key, pending);
}

export function publishProjectFileSaveStatus(runtime: Readonly<{ copy: object; setStatus: NativeProjectServiceRuntime['setStatus'] }>, associationFailed: boolean): void {
	if (associationFailed) {
		setLocalizedStatus(runtime.setStatus, runtime.copy, 'projectFileAssociationUnavailable', undefined, 'info', {
			fallback: 'File saved. Its location could not be remembered for future saves.',
		});
	} else setLocalizedStatus(runtime.setStatus, runtime.copy, 'projectSaved', undefined, 'success');
}
