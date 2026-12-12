/* SPDX-License-Identifier: AGPL-3.0-only */

/** Resolve the URL aliases of a directory document to the path used by the build. */
export function directoryDocumentPath(pathname = '/') {
	let path;
	try {
		path = decodeURI(pathname);
	} catch {
		return null;
	}
	if (!path.startsWith('/') || path.includes('//')) return null;
	if (path.endsWith('/index.html')) return path.slice(0, -'index.html'.length);
	return path.endsWith('/') ? path : `${path}/`;
}
