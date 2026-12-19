/* SPDX-License-Identifier: AGPL-3.0-only */

import { AUDIOCOM_CLOUD_BLOCK_BYTES, AUDIOCOM_CLOUD_BLOCKS, AUDIOCOM_CLOUD_BYTES, AUDIOCOM_CLOUD_METADATA_BYTES, AUDIOCOM_PROJECT_ID,
	AUDIOCOM_SNAPSHOT_ID } from '../../../../src/common/editor/audiocom-resource-ids.ts';
import { record } from './contracts.ts';
import { nativeDownloadUrl, nativeProject, NATIVE_HASH } from './project-contracts.ts';
import { oauthJson, OAuthHttpError, type AudiocomOAuthFunctionContext } from './oauth-http.ts';
import type { OAuthHandlerDependencies } from './oauth-handlers.ts';
import type { AudiocomProviderConfiguration } from './provider-config.ts';
import { audiocomDownloadResponse } from './download-response.ts';

type CloudRead = (path: string) => Promise<unknown>;

/** Issue only the provider's signed read capabilities for the requested completed revision. */
export async function planAudiocomProjectDownload(
	query: URLSearchParams, control: CloudRead, provider: AudiocomProviderConfiguration, origin: string | null,
): Promise<Response> {
	const id = query.get('project') ?? '', requested = query.get('snapshot');
	if (query.size !== (requested === null ? 2 : 3) || (!AUDIOCOM_PROJECT_ID.test(id) && !AUDIOCOM_SNAPSHOT_ID.test(id))
		|| requested !== null && !AUDIOCOM_SNAPSHOT_ID.test(requested)) {
		throw new OAuthHttpError(400, 'invalid_request', 'Invalid cloud project or snapshot id.');
	}
	const project = nativeProject(await control(`/project/${id}`));
	if (project.id.toLowerCase() !== id.toLowerCase()) throw invalidSnapshot();
	const snapshotId = requested ?? project.snapshotId;
	if (!snapshotId) throw new OAuthHttpError(404, 'project_unavailable', 'This project has no completed snapshot.');
	const snapshot = record(await control(`/project/${id}/snapshot/${snapshotId}?expand=blocks,file_url`));
	if (typeof snapshot.id !== 'string' || snapshot.id.toLowerCase() !== snapshotId.toLowerCase()
		|| typeof snapshot.date_synced !== 'number' || snapshot.date_synced <= 0) throw invalidSnapshot();
	const metadataUrl = nativeDownloadUrl(snapshot.file_url, provider).href;
	if (snapshot.transport === 'file') {
		if (provider.kind !== 'audiocity' || (snapshot.format !== 'aup3' && snapshot.format !== 'aup4')) throw invalidSnapshot();
		return oauthJson({ data: { name: project.name, snapshotId, archiveUrl: metadataUrl, format: snapshot.format } },
			200, { corsOrigin: origin, head: false });
	}
	if (!Array.isArray(snapshot.blocks) || snapshot.blocks.length > AUDIOCOM_CLOUD_BLOCKS) throw invalidSnapshot();
	const ids = new Set<string>();
	const blocks = snapshot.blocks.map((value: unknown) => {
		const block = record(value);
		if (typeof block.hash !== 'string' || !NATIVE_HASH.test(block.hash)) throw invalidSnapshot();
		const hash = block.hash.toUpperCase(), id = hash.slice(0, 8);
		if (id === '00000000' || ids.has(id)) throw invalidSnapshot();
		ids.add(id);
		return { hash, url: nativeDownloadUrl(block.url, provider).href };
	});
	return oauthJson({ data: { name: project.name, snapshotId, metadataUrl, blocks } }, 200, { corsOrigin: origin, head: false });
}

export function fetchAudiocomProjectPart(
	context: AudiocomOAuthFunctionContext, dependencies: OAuthHandlerDependencies, query: URLSearchParams,
	provider: AudiocomProviderConfiguration, origin: string | null,
): Promise<Response> {
	const kind = query.get('kind');
	if (query.size !== 3 || !query.has('url') || (kind !== 'metadata' && kind !== 'block' && !(kind === 'archive' && provider.kind === 'audiocity'))) {
		throw new OAuthHttpError(400, 'invalid_request', 'Invalid cloud project part.');
	}
	const url = nativeDownloadUrl(query.get('url'), provider);
	return audiocomDownloadResponse(context, dependencies, url, origin,
		kind === 'metadata' ? AUDIOCOM_CLOUD_METADATA_BYTES : kind === 'block' ? AUDIOCOM_CLOUD_BLOCK_BYTES : AUDIOCOM_CLOUD_BYTES, { kind });
}

function invalidSnapshot(): OAuthHttpError {
	return new OAuthHttpError(502, 'invalid_upstream_response', 'The audio provider returned an unsupported project snapshot.');
}
