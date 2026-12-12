/* SPDX-License-Identifier: AGPL-3.0-only */

import { productIdentity } from '../product-identities.js';

export function notFoundPageCopy(productId: string) {
	const { name } = productIdentity(productId);
	return {
		title: `Page not found · ${name}`,
		heading: 'Page not found',
		message: 'The page you requested may have moved or been removed.',
		editorLabel: `Open ${name}`,
		editorHref: '/en/',
	};
}

export function renderNotFoundDocument(productId: string): string {
	const copy = notFoundPageCopy(productId);
	return `<!doctype html>
<html lang="en" dir="ltr">
	<head>
		<meta charset="UTF-8" />
		<meta name="viewport" content="width=device-width, initial-scale=1" />
		<meta name="robots" content="noindex, nofollow" />
		<title>${copy.title}</title>
		<style>
			:root { color-scheme: light dark; font: 1rem/1.5 system-ui, sans-serif; }
			main { max-width: 38rem; margin: 12vh auto 0; padding: 1.5rem; }
		</style>
	</head>
	<body>
		<main>
			<h1>${copy.heading}</h1>
			<p>${copy.message}</p>
			<p><a href="${copy.editorHref}">${copy.editorLabel}</a></p>
		</main>
	</body>
</html>
`;
}

export function soundscaperNotFoundResponse(method: string): Response {
	return new Response(method === 'HEAD' ? null : renderNotFoundDocument('soundscaper'), {
		status: 404,
		headers: {
			'Content-Type': 'text/html; charset=utf-8',
			'Cache-Control': 'no-store',
		},
	});
}
