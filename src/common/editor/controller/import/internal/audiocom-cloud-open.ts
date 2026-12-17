/* SPDX-License-Identifier: AGPL-3.0-only */

import { AUDIOCOM_CLOUD_BLOCKS, AUDIOCOM_CLOUD_BYTES, AUDIOCOM_SNAPSHOT_ID } from '../../../audiocom-resource-ids.ts';
import { sanitizeSuggestedFileName } from '../../../portable-save-file-name.ts';
import { createAudiocomProjectArchiveTransport } from './audiocom-project-archive-client.ts';

interface CloudProjectOpenPorts {
	readonly apiOrigin: string;
	readonly assertCurrent: () => void;
	readonly openProject: (file: File, signal: AbortSignal) => Promise<unknown>;
	readonly openAudio: (file: File, signal: AbortSignal) => Promise<unknown>;
}

export async function openAudiocomCloudAudio(
	ports: CloudProjectOpenPorts, audioId: string, signal: AbortSignal,
): Promise<unknown> {
	const { request, data, read } = createAudiocomProjectArchiveTransport({ apiOrigin: ports.apiOrigin });
	const response = await request(`library?${new URLSearchParams({ audioId })}`, { signal });
	if (!response.ok) return await data(response);
	const name = /^attachment; filename\*=UTF-8''(\S+)$/iu.exec(response.headers.get('Content-Disposition') ?? '')?.[1];
	if (!name) {
		await response.body?.cancel();
		throw new Error('The audio provider did not identify the downloaded file.');
	}
	const blob = await read(response, AUDIOCOM_CLOUD_BYTES, false);
	const file = new File([blob], sanitizeSuggestedFileName(decodeURIComponent(name)));
	signal.throwIfAborted();
	ports.assertCurrent();
	return await ports.openAudio(file, signal);
}

export async function openAudiocomCloudProject(
	ports: CloudProjectOpenPorts, project: string, snapshot: string | null, signal: AbortSignal,
): Promise<unknown> {
	const { request, data, read } = createAudiocomProjectArchiveTransport({ apiOrigin: ports.apiOrigin });
	const params = new URLSearchParams({ phase: 'download', project });
	if (snapshot) params.set('snapshot', snapshot);
	const result = record(await data(await request(`projects?${params}`, { signal })));
	if (typeof result.name !== 'string' || !result.name.trim() || result.name.length > 256
		|| typeof result.snapshotId !== 'string' || !AUDIOCOM_SNAPSHOT_ID.test(result.snapshotId)
		|| snapshot && result.snapshotId.toLowerCase() !== snapshot.toLowerCase()) throw invalidPlan();
	const readPart = async (kind: string, url: string, maximum: number): Promise<Blob> => {
		signal.throwIfAborted();
		ports.assertCurrent();
		const response = await request(`projects?${new URLSearchParams({ phase: 'download-part', kind, url })}`, { signal });
		if (!response.ok) await data(response);
		return read(response, maximum, false);
	};
	const stem = sanitizeSuggestedFileName(result.name).replace(/\.aup[34]$/iu, '');
	let file: File;
	if (typeof result.archiveUrl === 'string' && (result.format === 'aup3' || result.format === 'aup4')) {
		file = new File([await readPart('archive', result.archiveUrl, AUDIOCOM_CLOUD_BYTES)], `${stem}.${result.format}`);
	} else {
		if (typeof result.metadataUrl !== 'string' || !Array.isArray(result.blocks) || result.blocks.length > AUDIOCOM_CLOUD_BLOCKS) throw invalidPlan();
		const blocks = result.blocks.map(value => {
			const block = record(value);
			if (typeof block.hash !== 'string' || !/^[a-f0-9]{64}$/iu.test(block.hash)
				|| typeof block.url !== 'string' || block.url.length > 8192) throw invalidPlan();
			return { hash: block.hash, url: block.url };
		});
		const { restoreAudiocomCloudProject } = await import('./audiocom-native-project-download.ts');
		const { bytes, format } = await restoreAudiocomCloudProject({ metadataUrl: result.metadataUrl, blocks }, readPart, signal);
		file = new File([bytes], `${stem}.${format}`);
	}
	signal.throwIfAborted();
	ports.assertCurrent();
	return await ports.openProject(file, signal);
}

function record(value: unknown): Readonly<Record<string, unknown>> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidPlan();
	return value as Readonly<Record<string, unknown>>;
}

function invalidPlan(): Error {
	return new Error('The audio provider returned an invalid cloud project download plan.');
}
