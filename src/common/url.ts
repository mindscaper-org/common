export function withBase(href: string) {
	if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(href)) {
		return href;
	}

	const base = (import.meta.env?.BASE_URL ?? '').replace(/\/$/, '');

	return !base || href.startsWith(`${base}/`) ? href : `${base}${href.startsWith('/') ? href : `/${href}`}`;
}
