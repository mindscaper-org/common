/* SPDX-License-Identifier: AGPL-3.0-only */

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Connect, Plugin } from 'vite';

import { COMMITTED_LOCALE_TAGS } from '../../src/common/i18n/locales.js';
import { directoryDocumentPath } from '../../src/common/site/directory-document-path.js';
import { renderNotFoundDocument } from '../../src/common/site/not-found-page.ts';
import { soundscaperDocumentRoute } from '../../src/common/site/soundscaper-document-route.ts';
import { isTransferRoutePath } from '../../src/common/transfer/transfer-route-path.ts';
import { retiredProductRedirects, webBuildRouting } from './product-web-routing.mjs';

/** Match the published document routes when Pages is unavailable locally. */
export function localSoundscaperDocumentsPlugin(): Plugin {
	const notFound = renderNotFoundDocument('soundscaper');
	const routing = webBuildRouting({ SCAPE_PRODUCT: 'soundscaper' });
	const redirects = new Map(retiredProductRedirects(routing, COMMITTED_LOCALE_TAGS).map(
		(redirect) => [redirect.source, redirect],
	));
	const middleware = (previewRoot?: string): Connect.NextHandleFunction => (request, response, next) => {
		const { method } = request;
		const accept = request.headers.accept;
		if ((method !== 'GET' && method !== 'HEAD') || (accept && !accept.includes('text/html') && !accept.includes('*/*'))) {
			next();
			return;
		}
		const { pathname, search } = new URL(request.originalUrl ?? request.url ?? '/', 'http://localhost');
		const redirect = redirects.get(pathname);
		if (redirect) {
			response.writeHead(redirect.status, { Location: `${redirect.destination}${search}` }).end();
			return;
		}
		const documentPath = directoryDocumentPath(pathname);
		if (documentPath && (soundscaperDocumentRoute(pathname) || isTransferRoutePath(pathname))) {
			const indexPath = `${documentPath}index.html`;
			if (previewRoot === undefined || statSync(resolve(previewRoot, `.${indexPath}`), { throwIfNoEntry: false })?.isFile()) {
				request.url = previewRoot === undefined ? '/index.html' : indexPath;
				next();
				return;
			}
		}
		response.writeHead(404, {
			'Content-Type': 'text/html; charset=utf-8',
			'Cache-Control': 'no-store',
		}).end(method === 'HEAD' ? undefined : notFound);
	};
	return {
		name: 'scape-local-soundscaper-documents',
		config: () => ({ appType: 'mpa' }),
		configureServer: (server) => () => { server.middlewares.use(middleware()); },
		configurePreviewServer: (server) => () => {
			server.middlewares.use(middleware(resolve(server.config.root, server.config.build.outDir)));
		},
	};
}
