/* SPDX-License-Identifier: AGPL-3.0-only */

import { COMMITTED_LOCALE_TAGS } from '../i18n/locales.js';
import { directoryDocumentPath } from './directory-document-path.js';
import { PRIVACY_POLICY_LOCALES } from './privacy-policy-path.ts';

export function soundscaperDocumentRoute(pathname?: string): {
	locale: string;
	embedded: boolean;
	privacyPolicy?: true;
} | null {
	const path = directoryDocumentPath(pathname);
	if (path === null) return null;
	if (path === '/') return { locale: 'en', embedded: false };

	const [first, second, extra] = path.slice(1, -1).split('/');
	if (extra !== undefined) return null;
	if (first === 'privacy' && (second === undefined || PRIVACY_POLICY_LOCALES.some(locale => locale === second))) {
		return { locale: second ?? 'en', embedded: false, privacyPolicy: true };
	}
	const embedded = first === 'embed';
	const locale = embedded ? second : second === undefined ? first : undefined;
	return locale && COMMITTED_LOCALE_TAGS.includes(locale) ? { locale, embedded } : null;
}
