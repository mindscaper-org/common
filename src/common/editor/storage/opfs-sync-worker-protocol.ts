/* SPDX-License-Identifier: AGPL-3.0-only */

import { isObjectValue } from '../../foundation/object-value.ts';
import { isNonEmptyString } from '../../foundation/scalar-admission.ts';

export const OPFS_SYNC_OPERATION_IDS = Object.freeze([
	'canonical-pcm-chunk-read',
	'canonical-pcm-chunk-write',
	'media-asset-chunk-read',
	'media-asset-chunk-write',
	'derivative-payload-read',
	'derivative-payload-write',
] as const);

export type OpfsSyncOperationId = typeof OPFS_SYNC_OPERATION_IDS[number];

const OPERATION_IDS = new Set<string>(OPFS_SYNC_OPERATION_IDS);
const MAXIMUM_OPFS_PATH_BYTES = 255;
export const MAXIMUM_OPFS_SYNC_CHUNK_BYTES = 16 * 1024 * 1024;
export const OPFS_WRITE_RECEIPT_DIRECTORY = '.scape-opfs-write-receipts';

export function assertOpfsSyncOperationId(value: unknown): asserts value is OpfsSyncOperationId {
	if (typeof value !== 'string' || !OPERATION_IDS.has(value)) {
		throw new TypeError('A known OPFS operation id is required.');
	}
}

export function normalizeOpfsWorkerPath(value: unknown): string {
	// UTF-8 needs at most three bytes per UTF-16 code unit.
	if (!isNonEmptyString(value)
		|| value.length > MAXIMUM_OPFS_PATH_BYTES
		|| value === '.'
		|| value === '..'
		|| value === OPFS_WRITE_RECEIPT_DIRECTORY
		|| /[/\\]/u.test(value)
		|| value.includes('\0')
		|| (value.length > MAXIMUM_OPFS_PATH_BYTES / 3
			&& new TextEncoder().encode(value).byteLength > MAXIMUM_OPFS_PATH_BYTES)) {
		throw new TypeError('A safe OPFS path is required.');
	}
	return value;
}

export function normalizeOpfsReadRange(
	offsetValue: unknown,
	lengthValue: unknown,
): Readonly<{ offset: number; length: number }> {
	const offset = Number(offsetValue);
	const length = Number(lengthValue);
	if (!Number.isSafeInteger(offset) || offset < 0
		|| !Number.isSafeInteger(length) || length < 0
		|| length > MAXIMUM_OPFS_SYNC_CHUNK_BYTES
		|| !Number.isSafeInteger(offset + length)) {
		throw new RangeError('A non-negative safe OPFS read range is required.');
	}
	return Object.freeze({ offset, length });
}

const nativeExceptionName = typeof DOMException === 'function'
	? Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')?.get : undefined;

/** Native branding excludes ordinary errors with an imitation name. */
export function opfsNativeExceptionName(error: unknown): string | undefined {
	try { return nativeExceptionName?.call(error); }
	catch { return undefined; }
}

export function hasOpfsErrorName(error: unknown, name: string): boolean {
	try { return (error as { readonly name?: unknown } | null)?.name === name; }
	catch { return false; }
}

export function isOpfsOwnershipConflict(error: unknown): boolean {
	return hasOpfsErrorName(error, 'NoModificationAllowedError');
}

const releasedOpfsOpens = new WeakSet<object>();

export function markOpfsOpenReleased(cause: unknown): object {
	const error = isObjectValue(cause) ? cause : new Error('OPFS writer did not open.', { cause });
	releasedOpfsOpens.add(error);
	return error;
}

export function hasOpfsOpenRelease(error: unknown): boolean {
	return isObjectValue(error) && releasedOpfsOpens.has(error);
}

export function serializeOpfsWorkerError(error: unknown): Readonly<{
	name: string;
	message: string;
	code?: string;
	openReleased?: true;
}> {
	let name = 'Error', message = 'OPFS worker failed.', code: string | undefined;
	try {
		if (error && typeof error === 'object') {
			const candidate = error as { readonly name?: unknown; readonly message?: unknown; readonly code?: unknown };
			if (typeof candidate.name === 'string' && candidate.name) name = candidate.name;
			if (typeof candidate.message === 'string' && candidate.message) message = candidate.message;
			if (typeof candidate.code === 'string' && candidate.code) code = candidate.code;
		} else if (error) message = String(error);
	} catch { /* An opaque exception must still settle the worker request. */ }
	return Object.freeze({
		name, message,
		...(code && { code }),
		...(hasOpfsOpenRelease(error) && { openReleased: true as const }),
	});
}

export function deserializeOpfsWorkerError(value: unknown): Error {
	const candidate = value && typeof value === 'object'
		? value as { readonly name?: unknown; readonly message?: unknown; readonly code?: unknown; readonly openReleased?: unknown }
		: null;
	const error = new Error(
		typeof candidate?.message === 'string' && candidate.message
			? candidate.message
			: 'OPFS worker failed.',
	);
	error.name = typeof candidate?.name === 'string' && candidate.name ? candidate.name : 'Error';
	if (typeof candidate?.code === 'string' && candidate.code) {
		(error as Error & { code?: string }).code = candidate.code;
	}
	if (candidate?.openReleased === true) releasedOpfsOpens.add(error);
	return error;
}
