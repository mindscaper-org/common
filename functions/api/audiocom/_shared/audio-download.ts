/* SPDX-License-Identifier: AGPL-3.0-only */

import { AUDIOCOM_AUDIO_ID, AUDIOCOM_CLOUD_BYTES, AUDIOCOM_SNAPSHOT_ID } from '../../../../src/common/editor/audiocom-resource-ids.ts';
import { record, trustedAssetUrl, trustedUploadUrl } from './contracts.ts';
import { accessTokenForSession, type OAuthHandlerDependencies } from './oauth-handlers.ts';
import { OAuthHttpError, readUpstreamJson, type AudiocomOAuthFunctionContext } from './oauth-http.ts';
import { providerConfiguration, trustedProviderMediaUrl } from './provider-config.ts';
import { checkResponse, providerFetch } from './provider-fetch.ts';
import { audiocomDownloadResponse } from './download-response.ts';

const FORMAT_EXTENSIONS = new Map([
	['wav', 'wav'], ['wave', 'wav'], ['flac', 'flac'], ['mp3', 'mp3'], ['mpeg', 'mp3'], ['mp2', 'mp2'],
	['ogg', 'ogg'], ['vorbis', 'ogg'], ['opus', 'opus'], ['aac', 'aac'], ['m4a', 'm4a'], ['mp4', 'm4a'], ['webm', 'webm'],
	['aiff', 'aiff'], ['aif', 'aiff'], ['wavpack', 'wv'], ['wv', 'wv'], ['wma', 'wma'], ['caf', 'caf'],
]);

/** Resolve the original from the provider's authenticated download API. */
export async function downloadAudiocomAudio(
	context: AudiocomOAuthFunctionContext, dependencies: OAuthHandlerDependencies, id: string, origin: string | null,
): Promise<Response> {
	if (!AUDIOCOM_AUDIO_ID.test(id) && !AUDIOCOM_SNAPSHOT_ID.test(id)) throw new OAuthHttpError(400, 'invalid_request', 'Invalid cloud audio id.');
	const { accessToken, authorized } = await accessTokenForSession(context, dependencies);
	context = authorized.context;
	const provider = providerConfiguration(context.env);
	const control = async (path: string): Promise<unknown> => {
		const response = await providerFetch(context, dependencies, new URL(path, provider.apiOrigin), {
			headers: { Accept: 'application/json', Authorization: `Bearer ${accessToken}` },
		});
		if ([403, 404].includes(response.status)) {
			await response.body?.cancel();
			throw new OAuthHttpError(response.status, 'download_unavailable', 'The audio file is unavailable to this account.');
		}
		await checkResponse(response, authorized, dependencies);
		return readUpstreamJson(response, 1024 * 1024);
	};
	const audio = record(await control(`/audio/${id}?fields=id,title`));
	if (String(audio.id) !== id || typeof audio.title !== 'string' || !audio.title.trim()) throw invalidDownload();
	const result = await control(`/download/${id}`);
	const entries: unknown = Array.isArray(result) ? result : record(result).items;
	if (!Array.isArray(entries) || !entries.length || entries.length > 32) throw invalidDownload();
	const items = entries.map(record);
	const part = items.find(item => item.source === true) ?? items[0]!;
	const format = typeof part.format === 'string' ? FORMAT_EXTENSIONS.get(part.format.toLowerCase().replace(/^audio\/(?:x-)?/u, '')) : undefined;
	const size = Number(part.size);
	if (!format || !Number.isSafeInteger(size) || size < 1 || size > AUDIOCOM_CLOUD_BYTES) throw invalidDownload();
	let url: URL;
	if (provider.kind === 'audiocity') {
		url = trustedProviderMediaUrl(part.url, provider, id.startsWith('shared-') ? id : undefined);
	} else if (part.source === true) {
		url = trustedUploadUrl(part.url, provider);
		if (url.hostname === 's3.eu-central-1.wasabisys.com' && !url.searchParams.get('X-Amz-Signature')) throw invalidDownload();
	} else url = trustedAssetUrl(part.url, provider);
	const name = [...audio.title.replace(/[\\/\p{Cc}]/gu, '_').trim()].slice(0, 128).join('').replace(/\p{Cs}/gu, '\uFFFD');
	return audiocomDownloadResponse(context, dependencies, url, origin, size, { kind: 'audio', fileName: `${name}.${format}` });
}

function invalidDownload(): OAuthHttpError {
	return new OAuthHttpError(502, 'invalid_upstream_response', 'The audio provider returned invalid download metadata.');
}
