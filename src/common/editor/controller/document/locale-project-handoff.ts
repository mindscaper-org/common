/* SPDX-License-Identifier: AGPL-3.0-only */

import { isNonArrayObject } from '../../../foundation/non-array-object.ts';
import { isNonEmptyString } from '../../../foundation/scalar-admission.ts';

export const LOCALE_PROJECT_HANDOFF_SETTING = 'locale-navigation-project';
const HANDOFF_LIFETIME_MS = 5 * 60 * 1_000;

interface HandoffStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

export interface LocaleProjectHandoffResources {
	readonly storage: () => HandoffStorage | null | undefined;
	readonly location: () => Readonly<{ href: string; pathname: string }> | undefined;
	readonly now: () => number;
	readonly replaceAddress?: (address: string) => void;
}

/** Carry the current document across an interface-language reload in this tab. */
export function rememberLocaleProjectHandoff(resources: LocaleProjectHandoffResources, productId: string, projectId: unknown, destination: string) {
	const href = resources.location()?.href;
	if (!isNonEmptyString(projectId) || !href) return destination;
	const current = new URL(href);
	const target = new URL(destination, current);
	if (target.origin !== current.origin) return destination;
	const key = productId === 'soundscaper' ? LOCALE_PROJECT_HANDOFF_SETTING
		: `${productId}:${LOCALE_PROJECT_HANDOFF_SETTING}`;
	const encoded = JSON.stringify({ projectId, pathname: target.pathname, expiresAt: resources.now() + HANDOFF_LIFETIME_MS });
	const storage = tabStorage(resources);
	if (storage) {
		try { storage.setItem(key, encoded); return destination; }
		catch { /* The same-tab handoff can travel in a fragment instead. */ }
	}
	if (target.hash) return destination;
	target.hash = new URLSearchParams({ [key]: encoded }).toString();
	return target.href;
}

/** The handoff affects this one navigation, never the saved next-session policy. */
export function consumeLocaleProjectHandoff(resources: LocaleProjectHandoffResources, key: string): string | null {
	const location = resources.location();
	if (!location) return null;
	const fragment = takeLocaleProjectFragment(location.href, key, resources.replaceAddress);
	const storage = tabStorage(resources);
	let encoded = fragment;
	try {
		encoded ??= storage?.getItem(key) ?? null;
		if (encoded !== null) storage?.removeItem(key);
	} catch {
		encoded = fragment;
	}
	return validLocaleProjectId(encoded, location.pathname, resources.now());
}

function takeLocaleProjectFragment(href: string, key: string, replaceAddress?: (address: string) => void) {
	if (!replaceAddress || !href.includes('#')) return null;
	try {
		const url = new URL(href);
		const parameters = new URLSearchParams(url.hash.slice(1));
		const encoded = parameters.get(key);
		if (encoded === null || parameters.size !== 1) return null;
		url.hash = '';
		replaceAddress(url.href);
		return encoded;
	} catch { return null; }
}

function validLocaleProjectId(encoded: string | null, pathname: string, now: number): string | null {
	if (encoded === null) return null;
	try {
		const value: unknown = JSON.parse(encoded);
		if (!isNonArrayObject(value)) return null;
		const request = value as Readonly<Record<string, unknown>>;
		return isNonEmptyString(request.projectId) && request.pathname === pathname
			&& typeof request.expiresAt === 'number' && request.expiresAt >= now
			? request.projectId : null;
	} catch { return null; }
}

function tabStorage(resources: LocaleProjectHandoffResources) {
	try { return resources.storage() ?? null; }
	catch { return null; }
}
