/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	APP_ORIGIN,
	MAX_LINKED_VIDEO_PLAYBACK_CAPABILITY_FILE_BYTES,
	READ_CAPABILITY_PREFIX,
	READ_PROFILE_LINKED_AUDIO_RANGE_V1,
	READ_PROFILE_LINKED_VIDEO_RANGE_V1,
	READ_PROFILE_MATERIALIZED_V1,
} from './constants.js';

export const MAX_LINKED_ORIGINAL_LOCATOR_REFERENCES = 128;
const REGISTRY_UNAVAILABLE = 'linked-original-registry-unavailable';

/** Each product supplies the descriptor validator and the authority for one media kind. */
export function createLinkedOriginalLoadHandler({ ownerFor, releaseRead, store }, kind, rangeProfile, sanitize) {
	return async (event, request, ranged) => {
		const owner = reference(ownerFor(event));
		const options = { owner, expectedRevision: request.expectedRevision, expectedKind: kind };
		let loaded;
		try {
			loaded = await (ranged ? store.leaseRange(request.locatorId, options) : store.load(request.locatorId, options));
		} catch (error) {
			if (error?.code === REGISTRY_UNAVAILABLE) return REGISTRY_UNAVAILABLE;
			throw error;
		}
		if (loaded === null) return null;
		try {
			return sanitize(loaded, ranged ? rangeProfile : READ_PROFILE_MATERIALIZED_V1);
		} catch (error) {
			await rollbackReadCapability(releaseRead, loaded, owner, error);
		}
	};
}

export function assertDependencies({ dialog, handle, ownerFor, releaseRead, store, windowFor }) {
	if (!dialog || typeof dialog.showOpenDialog !== 'function'
		|| typeof handle !== 'function' || typeof ownerFor !== 'function'
		|| typeof windowFor !== 'function' || typeof releaseRead !== 'function'
		|| !store || typeof store !== 'object') {
		throw new TypeError('Linked-original IPC requires its main-process dependencies.');
	}
	for (const method of ['registerPath', 'load', 'leaseRange', 'reconcileStartup', 'release']) {
		if (typeof store[method] !== 'function') {
			throw new TypeError(`Linked-original locator store is missing ${method}.`);
		}
	}
}

export function capabilityUrl(value, { id, name, readProfile }) {
	const expected = `${APP_ORIGIN}${READ_CAPABILITY_PREFIX}${readProfile}/${id}/${encodeURIComponent(name)}`;
	let url;
	try {
		url = new URL(String(value || ''));
	} catch {
		throw new TypeError('Invalid linked-original read capability URL.');
	}
	if (url.href !== expected) throw new TypeError('Invalid linked-original read capability URL.');
	return url.href;
}

export function opaqueToken(value, message) {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw new TypeError(message);
	return value;
}

export function linkedOriginalName(value) {
	if (typeof value !== 'string' || !value || value !== value.trim()
		|| value.length > 255 || value === '.' || value === '..'
		|| value.includes('/') || value.includes('\\') || hasControlCharacters(value)) {
		throw new TypeError('Invalid linked-original name.');
	}
	return value;
}

function hasControlCharacters(value) {
	for (const character of value) {
		if (character.codePointAt(0) <= 0x1f) return true;
	}
	return false;
}

export function linkedOriginalSize(value, readProfile = READ_PROFILE_MATERIALIZED_V1) {
	const size = nonNegativeSafeInteger(value, 'Linked-original size');
	const maximum = [READ_PROFILE_LINKED_AUDIO_RANGE_V1, READ_PROFILE_LINKED_VIDEO_RANGE_V1].includes(readProfile)
		? MAX_LINKED_VIDEO_PLAYBACK_CAPABILITY_FILE_BYTES
		: Number.MAX_SAFE_INTEGER;
	if (size < 1 || size > maximum) {
		throw new RangeError('Linked-original size exceeds its read limit.');
	}
	return size;
}

export function nonNegativeSafeInteger(value, label) {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError(`${label} must be a non-negative safe integer.`);
	}
	return value;
}

export function reference(value) {
	if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
		throw new TypeError('A linked-original renderer owner is required.');
	}
	return value;
}

export function strictBoolean(value) {
	if (value !== true && value !== false) throw new TypeError('Linked-original release returned an invalid result.');
	return value;
}

export async function rollbackLocator(store, locator, owner, cause, kind = 'video') {
	const reference = possibleLocatorReference(locator);
	if (!reference) throw cause;
	try {
		if (await store.release(reference.locatorId, {
			owner, expectedRevision: reference.locatorRevision,
			...(kind === 'video' ? {} : { expectedKind: kind }),
		}) !== true) throw new Error('Linked-original locator cleanup was not acknowledged.');
	} catch (cleanupError) {
		throw new AggregateError(
			[cause, cleanupError],
			'Linked-original locator validation and cleanup both failed.',
			{ cause: cleanupError },
		);
	}
	throw cause;
}

function possibleLocatorReference(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const fields = ['locatorId', 'locatorRevision'];
	const output = Object.create(null);
	for (const field of fields) {
		const descriptor = Object.getOwnPropertyDescriptor(value, field);
		if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')
			|| typeof descriptor.value !== 'string' || !/^[a-f0-9]{64}$/u.test(descriptor.value)) return null;
		output[field] = descriptor.value;
	}
	return Object.freeze(output);
}

async function rollbackReadCapability(releaseRead, loaded, owner, cause) {
	let id;
	try {
		id = opaqueToken(loaded?.descriptor?.id, 'Invalid linked-original read identifier.');
	} catch {
		throw cause;
	}
	try {
		if (await releaseRead(id, owner) !== true) {
			throw new Error('Linked-original read cleanup was not acknowledged.');
		}
	} catch (cleanupError) {
		throw new AggregateError(
			[cause, cleanupError],
			'Linked-original read validation and cleanup both failed.',
			{ cause: cleanupError },
		);
	}
	throw cause;
}
