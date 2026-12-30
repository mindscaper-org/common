/* SPDX-License-Identifier: AGPL-3.0-only */

import { AUDIOCOM_CLOUD_BLOCKS, AUDIOCOM_CLOUD_BYTES, AUDIOCOM_SNAPSHOT_ID } from '../../../audiocom-resource-ids.ts';
import { sanitizeSuggestedFileName } from '../../../portable-save-file-name.ts';
import { AudiocomApiError } from './audiocom-api-client.ts';
import type { NativeCloudPart } from './audiocom-native-project-download.ts';
import { createAudiocomProjectArchiveTransport } from './audiocom-project-archive-client.ts';
import { isNonArrayObject } from '../../../../foundation/non-array-object.ts';
import { isNonBlankString, isNonEmptyString } from '../../../../foundation/scalar-admission.ts';

interface CloudProjectOpenPorts {
	readonly apiOrigin: string;
	readonly assertCurrent: () => void;
	readonly openProject: (file: File, signal: AbortSignal) => Promise<unknown>;
	readonly openAudio: (file: File, signal: AbortSignal) => Promise<unknown>;
}

type CloudProjectPlan = { readonly name: string; readonly snapshotId: string } & (
	| { readonly kind: 'archive'; readonly url: string; readonly format: 'aup3' | 'aup4' }
	| { readonly kind: 'native'; readonly metadataUrl: string; readonly blocks: ReadonlyMap<string, string> }
);
type ProjectPart = NativeCloudPart | { readonly kind: 'archive' };

export async function openAudiocomCloudAudio(
	ports: CloudProjectOpenPorts, audioId: string, signal: AbortSignal,
): Promise<unknown> {
	const { download, read } = createAudiocomProjectArchiveTransport({ apiOrigin: ports.apiOrigin });
	const file = await download(`library?${new URLSearchParams({ audioId })}`, signal, async response => {
		const name = /^attachment; filename\*=UTF-8''(\S+)$/iu.exec(response.headers.get('Content-Disposition') ?? '')?.[1];
		if (!name) {
			await response.body?.cancel();
			throw new Error('The audio provider did not identify the downloaded file.');
		}
		const blob = await read(response, AUDIOCOM_CLOUD_BYTES, false);
		return new File([blob], sanitizeSuggestedFileName(decodeURIComponent(name)));
	});
	signal.throwIfAborted();
	ports.assertCurrent();
	return await ports.openAudio(file, signal);
}

export async function openAudiocomCloudProject(
	ports: CloudProjectOpenPorts, project: string, snapshot: string | null, signal: AbortSignal,
): Promise<unknown> {
	const { request, download, data, read } = createAudiocomProjectArchiveTransport({ apiOrigin: ports.apiOrigin });
	const loadPlan = async (selected: string | null): Promise<CloudProjectPlan> => {
		signal.throwIfAborted();
		ports.assertCurrent();
		const params = new URLSearchParams({ phase: 'download', project });
		if (selected) params.set('snapshot', selected);
		return projectPlan(await data(await request(`projects?${params}`, { signal })), selected);
	};
	const initial = await loadPlan(snapshot);
	let current = initial;
	let renewed = false;
	const readPart = async (part: ProjectPart, maximum: number): Promise<Blob> => {
		const readUrl = (url: string): Promise<Blob> => {
			signal.throwIfAborted();
			ports.assertCurrent();
			const params = new URLSearchParams({ phase: 'download-part', kind: part.kind, url });
			return download(`projects?${params}`, signal, response => read(response, maximum, false));
		};
		const url = partUrl(current, part);
		try { return await readUrl(url); }
		catch (error) {
			if (renewed || !(error instanceof AudiocomApiError) || error.status !== 410 || error.code !== 'project_download_link_unavailable') throw error;
			renewed = true;
			const replacement = await loadPlan(initial.snapshotId);
			if (!sameProjectParts(initial, replacement)) throw invalidPlan();
			const replacementUrl = partUrl(replacement, part);
			if (replacementUrl === url) throw error;
			current = replacement;
			return await readUrl(replacementUrl);
		}
	};
	const stem = sanitizeSuggestedFileName(initial.name).replace(/\.aup[34]$/iu, '');
	let file: File;
	if (initial.kind === 'archive') {
		file = new File([await readPart({ kind: 'archive' }, AUDIOCOM_CLOUD_BYTES)], `${stem}.${initial.format}`);
	} else {
		const { restoreAudiocomCloudProject } = await import('./audiocom-native-project-download.ts');
		const { bytes, format } = await restoreAudiocomCloudProject(initial.blocks.keys(), readPart, signal);
		file = new File([bytes], `${stem}.${format}`);
	}
	signal.throwIfAborted();
	ports.assertCurrent();
	return await ports.openProject(file, signal);
}

function projectPlan(value: unknown, selected: string | null): CloudProjectPlan {
	const result = record(value);
	const { name, snapshotId } = result;
	if (!isNonBlankString(name) || name.length > 256
		|| typeof snapshotId !== 'string' || !AUDIOCOM_SNAPSHOT_ID.test(snapshotId)
		|| selected && snapshotId.toLowerCase() !== selected.toLowerCase()) throw invalidPlan();
	if (result.archiveUrl !== undefined) {
		if (result.format !== 'aup3' && result.format !== 'aup4') throw invalidPlan();
		return { kind: 'archive', name, snapshotId, url: downloadUrl(result.archiveUrl), format: result.format };
	}
	if (!Array.isArray(result.blocks) || result.blocks.length > AUDIOCOM_CLOUD_BLOCKS) throw invalidPlan();
	const blocks = new Map<string, string>(), ids = new Set<string>();
	for (const value of result.blocks) {
		const block = record(value);
		if (typeof block.hash !== 'string' || !/^[a-f0-9]{64}$/iu.test(block.hash)) throw invalidPlan();
		const hash = block.hash.toUpperCase(), id = hash.slice(0, 8);
		if (id === '00000000' || ids.has(id)) throw invalidPlan();
		ids.add(id);
		blocks.set(hash, downloadUrl(block.url));
	}
	return { kind: 'native', name, snapshotId, metadataUrl: downloadUrl(result.metadataUrl), blocks };
}

function downloadUrl(value: unknown): string {
	if (!isNonEmptyString(value) || value.length > 8192) throw invalidPlan();
	return value;
}

function partUrl(plan: CloudProjectPlan, part: ProjectPart): string {
	if (plan.kind === 'archive' && part.kind === 'archive') return plan.url;
	if (plan.kind === 'native' && part.kind === 'metadata') return plan.metadataUrl;
	if (plan.kind === 'native' && part.kind === 'block') {
		const url = plan.blocks.get(part.hash);
		if (url) return url;
	}
	throw invalidPlan();
}

function sameProjectParts(original: CloudProjectPlan, replacement: CloudProjectPlan): boolean {
	if (original.kind === 'archive') return replacement.kind === 'archive' && replacement.format === original.format;
	return replacement.kind === 'native' && original.blocks.size === replacement.blocks.size
		&& [...original.blocks.keys()].every(hash => replacement.blocks.has(hash));
}

function record(value: unknown): Readonly<Record<string, unknown>> {
	if (!isNonArrayObject(value)) throw invalidPlan();
	return value as Readonly<Record<string, unknown>>;
}

function invalidPlan(): Error {
	return new Error('The audio provider returned an invalid cloud project download plan.');
}
