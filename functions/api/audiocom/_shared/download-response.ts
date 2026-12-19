/* SPDX-License-Identifier: AGPL-3.0-only */

import type { OAuthHandlerDependencies } from './oauth-handlers.ts';
import { oauthResponseHeaders, OAuthHttpError, type AudiocomOAuthFunctionContext } from './oauth-http.ts';
import { providerFetch } from './provider-fetch.ts';
import { limitedPreviewStream } from './streams.ts';

type DownloadPart = { readonly kind: 'audio'; readonly fileName: string }
	| { readonly kind: 'block' | 'metadata' | 'archive' };

/** Storage receives only its own signed capability, and the proxy streams bounded bytes. */
export async function audiocomDownloadResponse(
	context: AudiocomOAuthFunctionContext, dependencies: OAuthHandlerDependencies, url: URL, origin: string | null,
	maximum: number, part: DownloadPart,
): Promise<Response> {
	const response = await providerFetch(context, dependencies, url, { method: 'GET' }, true);
	if (part.kind !== 'audio' && [401, 403, 410].includes(response.status)) {
		await response.body?.cancel();
		throw new OAuthHttpError(410, 'project_download_link_unavailable', 'The cloud project download link is no longer available.');
	}
	const fileName = part.kind === 'audio' ? part.fileName : null;
	const length = response.headers.get('Content-Length');
	if (response.status !== 200 || !response.body || length !== null
		&& (!/^[1-9]\d{0,15}$/u.test(length) || Number(length) > maximum || fileName && Number(length) !== maximum)) {
		await response.body?.cancel();
		throw new OAuthHttpError(502, 'download_unavailable', 'The audio provider could not deliver the requested file.');
	}
	const type = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
	const audioType = fileName && (type?.startsWith('audio/') || type === 'application/ogg' || type === 'video/webm');
	const blockType = part.kind === 'block' && (type === 'audio/wavpack' || type === 'audio/x-wavpack');
	const projectType = !fileName && (type === 'text/xml' || type === 'application/xml' || type === 'application/x-audacity-project');
	if (type && type !== 'application/octet-stream' && !audioType && !projectType && !blockType) {
		await response.body.cancel();
		throw new OAuthHttpError(502, 'invalid_upstream_response', 'The audio provider returned an unsupported download type.');
	}
	const headers = oauthResponseHeaders(origin);
	headers.set('Content-Type', 'application/octet-stream');
	if (length !== null) headers.set('Content-Length', length);
	if (fileName) headers.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName).replaceAll("'", '%27')}`);
	return new Response(limitedPreviewStream(response.body, maximum, Boolean(fileName)), { headers });
}
