/* SPDX-License-Identifier: AGPL-3.0-only */

import type { FramescaperCaptureSessionManifestV1 } from '../../../framescaper-capture-session-manifest.ts';
import type { FramescaperCaptureSessionManifestRepository } from '../../../storage/framescaper-capture-session-manifest-repository.ts';
import type { inspectCaptureStorage } from './framescaper-capture-durable-storage.ts';

type Manifest = FramescaperCaptureSessionManifestV1;

export interface FramescaperCaptureRecoveryInventoryEntry {
	readonly manifest: FramescaperCaptureSessionManifestV1;
	readonly storageStatus: 'exact' | 'missing' | 'changed';
	readonly affectedStreamIds: readonly string[];
}

type InventoryPort = Pick<FramescaperCaptureSessionManifestRepository, 'listProject'>
	& Partial<Pick<FramescaperCaptureSessionManifestRepository, 'listProjects'>>;
type InspectedSession = Readonly<{
	manifest: Manifest;
	inspection: Awaited<ReturnType<typeof inspectCaptureStorage>>;
}>;

export async function readFramescaperCaptureRecoveryInventory(
	manifests: InventoryPort,
	projectIds: readonly string[],
	inspect: (projectId: string, sessionId: string) => Promise<InspectedSession | null>,
	retire: (manifest: Manifest) => Promise<void>,
): Promise<readonly FramescaperCaptureRecoveryInventoryEntry[]> {
	const entries: FramescaperCaptureRecoveryInventoryEntry[] = [];
	for (const listed of await listManifests(manifests, projectIds)) {
		const snapshot = await inspect(listed.projectFence.projectId, listed.sessionId);
		if (!snapshot) continue;
		if (snapshot.manifest.state === 'committed' || snapshot.manifest.state === 'discarded') {
			await retire(snapshot.manifest);
			continue;
		}
		entries.push(Object.freeze({
			manifest: snapshot.manifest,
			storageStatus: snapshot.inspection.storageStatus,
			affectedStreamIds: snapshot.inspection.affectedStreamIds,
		}));
	}
	return Object.freeze(entries);
}

async function listManifests(manifests: InventoryPort, projectIds: readonly string[]): Promise<readonly Manifest[]> {
	if (manifests.listProjects) return manifests.listProjects(projectIds);
	const listed: Manifest[] = [];
	for (const projectId of projectIds) listed.push(...await manifests.listProject(projectId));
	return listed;
}
