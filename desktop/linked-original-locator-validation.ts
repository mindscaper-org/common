/* SPDX-License-Identifier: AGPL-3.0-only */

import { isAbsolute } from 'node:path';
import { linkedPcmMimeTypeForName } from '../src/common/editor/linked-pcm-file-identity.ts';
import { isObjectValue } from '../src/common/foundation/object-value.ts';
import { isNonArrayObject } from '../src/common/foundation/non-array-object.ts';
import { isEnumerableDataPropertyDescriptor } from '../src/common/foundation/data-property-descriptor.ts';
import { isNonEmptyString } from '../src/common/foundation/scalar-admission.ts';

export type LinkedOriginalMediaKind = 'audio' | 'video';

export interface DesktopLinkedVideoLocatorReference {
	readonly locatorId: string;
	readonly locatorRevision: string;
}

export interface DesktopLinkedOriginalLocatorReference extends DesktopLinkedVideoLocatorReference {
	readonly kind: LinkedOriginalMediaKind;
}

export function linkedOriginalMediaKind(
	value: unknown,
	fallback?: LinkedOriginalMediaKind,
): LinkedOriginalMediaKind {
	if (value === undefined && fallback) return fallback;
	if (value !== 'audio' && value !== 'video') {
		throw new TypeError('A linked-original media kind must be audio or video.');
	}
	return value;
}

export function linkedOriginalMimeType(
	kind: LinkedOriginalMediaKind,
	value: unknown,
	name: string,
	label = 'A linked-original locator',
): string {
	if (typeof value !== 'string' || value.length > 128) {
		throw new TypeError(`${label} has an invalid MIME type.`);
	}
	if (kind === 'video') {
		if (!/^video\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u.test(value)) {
			throw new TypeError(`${label} requires a canonical video MIME type.`);
		}
		return value;
	}
	if (linkedPcmMimeTypeForName(name) === value) return value;
	throw new TypeError(`${label} requires canonical linked PCM audio metadata.`);
}

export function boundedLimit(value: number, maximum: number, label: string): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
		throw new RangeError(`${label} must be a positive integer no greater than ${maximum}.`);
	}
	return value;
}

export function requiredLocatorOwner(value: unknown): object {
	if ((!isObjectValue(value)) && typeof value !== 'function') {
		throw new TypeError('A linked-video locator owner is required.');
	}
	return value;
}

export function absoluteLinkedOriginalPath(value: unknown): string {
	if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) {
		throw new TypeError('A linked-video locator requires an absolute file path.');
	}
	return value;
}

export function linkedOriginalDisplayName(value: unknown): string {
	if (!isNonEmptyString(value) || value !== value.trim()
		|| value.length > 255 || value === '.' || value === '..'
		|| value.includes('/') || value.includes('\\') || /[\u0000-\u001f]/u.test(value)) {
		throw new TypeError('A linked-video locator display name is invalid.');
	}
	return value;
}

export function linkedOriginalOpaqueToken(value: unknown, message: string): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw new TypeError(message);
	return value;
}

export function nullableLocatorRevision(value: unknown): string | null {
	return value === null
		? null
		: linkedOriginalOpaqueToken(value, 'Invalid linked-video locator revision.');
}

export function linkedOriginalReadTimestamp(value: number): number {
	if (typeof value !== 'number') throw new RangeError('Linked-video modification time is invalid.');
	const timestamp = Math.max(0, Math.trunc(value));
	if (!Number.isSafeInteger(timestamp)) throw new RangeError('Linked-video modification time is invalid.');
	return timestamp;
}

export function linkedOriginalReconciliationReferences(
	value: unknown,
	maximum: number,
	scope?: LinkedOriginalMediaKind,
): readonly DesktopLinkedOriginalLocatorReference[] {
	if (!Array.isArray(value) || value.length > maximum) {
		throw new RangeError('Linked-video reconciliation reference count exceeds its limit.');
	}
	const identifiers = new Set<string>();
	return Object.freeze(value.map((item) => {
		if (!isNonArrayObject(item)) {
			throw new TypeError('A linked-video reconciliation reference must be an object.');
		}
		const keys = Reflect.ownKeys(item);
		const hasKind = keys.includes('kind');
		const fields = hasKind ? ['kind', 'locatorId', 'locatorRevision'] : ['locatorId', 'locatorRevision'];
		if (keys.length !== fields.length || fields.some((field) => !keys.includes(field))) {
			throw new TypeError('A linked-video reconciliation reference contains an unsupported field.');
		}
		const candidate = item as Readonly<Record<string, unknown>>;
		for (const key of fields) {
			const descriptor = Object.getOwnPropertyDescriptor(item, key);
			if (!isEnumerableDataPropertyDescriptor(descriptor)) {
				throw new TypeError(`Linked-video reconciliation ${key} must be an enumerable data field.`);
			}
		}
		const locatorId = linkedOriginalOpaqueToken(candidate.locatorId, 'Invalid linked-video locator identifier.');
		if (identifiers.has(locatorId)) {
			throw new Error('Linked-video reconciliation references duplicate locator identifiers.');
		}
		identifiers.add(locatorId);
		const kind = hasKind ? linkedOriginalMediaKind(candidate.kind) : 'video';
		if (scope !== undefined && scope !== kind) {
			throw new TypeError('Linked-original reconciliation references a kind outside its inventory scope.');
		}
		return Object.freeze({
			kind,
			locatorId,
			locatorRevision: linkedOriginalOpaqueToken(
				candidate.locatorRevision,
				'Invalid linked-video locator revision.',
			),
		});
	}));
}
