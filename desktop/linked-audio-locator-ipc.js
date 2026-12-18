/* SPDX-License-Identifier: AGPL-3.0-only */

import { basename, isAbsolute } from 'node:path';

import { IPC, READ_PROFILE_LINKED_AUDIO_RANGE_V1 } from './constants.js';
import {
	MAX_LINKED_ORIGINAL_LOCATOR_REFERENCES,
	assertDependencies, capabilityUrl, createLinkedOriginalLoadHandler, linkedOriginalName, linkedOriginalSize,
	nonNegativeSafeInteger, opaqueToken, reference, rollbackLocator, strictBoolean,
} from './linked-original-locator-ipc-support.js';
import { LINKED_PCM_EXTENSIONS, linkedPcmMimeTypeForPath } from './validation.js';

const AUDIO_CHOICE = Object.freeze({
	filters: Object.freeze([Object.freeze({
		name: 'Uncompressed PCM audio', extensions: LINKED_PCM_EXTENSIONS,
	})]),
});

/** Registers the user-authorized PCM chooser and its exact-original reader. */
export function registerDesktopLinkedAudioLocatorIpc(options) {
	const { dialog, handle, ownerFor, store, windowFor } = options;
	assertDependencies(options);
	const loadOriginal = createLinkedOriginalLoadHandler(
		options, 'audio', READ_PROFILE_LINKED_AUDIO_RANGE_V1, loadedLinkedAudioLocator,
	);
	handle(IPC.chooseLinkedAudioOriginal, async (event) => {
		const owner = reference(ownerFor(event));
		const result = await dialog.showOpenDialog(windowFor(), {
			title: 'Link uncompressed audio original',
			properties: ['openFile'],
			filters: AUDIO_CHOICE.filters,
		});
		const path = selectedAudioPath(result);
		if (path === null) return null;
		const locator = await store.registerPath(path, {
			kind: 'audio', owner,
			mimeType: linkedPcmMimeTypeForPath(path),
			displayName: basename(path).trim(),
		});
		try {
			return linkedAudioLocator(locator);
		} catch (error) {
			await rollbackLocator(store, locator, owner, error, 'audio');
		}
	});
	handle(IPC.loadLinkedAudioOriginal, async (event, value) => {
		const request = linkedAudioLoadRequest(value);
		return loadOriginal(event, request, request.range);
	});
}

/** The packaged audio route cannot use a mixed-kind inventory or release video custody. */
export function registerDesktopLinkedOriginalMaintenanceIpc({ handle, ownerFor, store }, scope) {
	handle(IPC.reconcileLinkedOriginals, async (event, value) => nonNegativeSafeInteger(
		await store.reconcileStartup(
			linkedOriginalReferences(value, scope),
			{ owner: reference(ownerFor(event)), ...(scope ? { kind: scope } : {}) },
		),
		'Linked-original reconciliation removal count',
	));
	handle(IPC.releaseLinkedOriginal, async (event, value) => {
		const locator = linkedOriginalReferences([value], scope)[0];
		return strictBoolean(await store.release(locator.locatorId, {
			owner: reference(ownerFor(event)),
			expectedRevision: locator.locatorRevision,
			expectedKind: locator.kind,
		}));
	});
}

function selectedAudioPath(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)
		|| typeof value.canceled !== 'boolean' || !Array.isArray(value.filePaths)) {
		throw new TypeError('The linked-audio chooser returned an invalid result.');
	}
	if (value.canceled) return null;
	if (value.filePaths.length !== 1 || typeof value.filePaths[0] !== 'string'
		|| !isAbsolute(value.filePaths[0])) {
		throw new TypeError('The linked-audio chooser must return a single supported audio path.');
	}
	const path = value.filePaths[0];
	if (!linkedPcmMimeTypeForPath(path)) {
		throw new TypeError('The selected uncompressed audio file type is not allowed.');
	}
	return path;
}

function linkedAudioLoadRequest(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('A linked-audio load request is required.');
	}
	const fields = ['locatorId', 'expectedRevision', 'range'];
	const keys = Reflect.ownKeys(value);
	if (keys.length !== fields.length || keys.some((key) => !fields.includes(key))) {
		throw new TypeError('A linked-audio load request contains an unsupported field.');
	}
	for (const field of fields) {
		const descriptor = Object.getOwnPropertyDescriptor(value, field);
		if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
			throw new TypeError(`Linked-audio load ${field} must be an enumerable data field.`);
		}
	}
	if (value.range !== true && value.range !== false) {
		throw new TypeError('Linked-audio range mode must be a boolean.');
	}
	const expectedRevision = value.expectedRevision === null
		? null
		: opaqueToken(value.expectedRevision, 'Invalid linked-audio locator revision.');
	if (value.range && expectedRevision === null) {
		throw new TypeError('Linked-audio range reads require an exact locator revision.');
	}
	return Object.freeze({
		locatorId: opaqueToken(value.locatorId, 'Invalid linked-audio locator identifier.'),
		expectedRevision,
		range: value.range,
	});
}

function linkedOriginalReferences(value, scope) {
	if (!Array.isArray(value) || value.length > MAX_LINKED_ORIGINAL_LOCATOR_REFERENCES) {
		throw new RangeError('Linked-original reconciliation reference count exceeds its limit.');
	}
	const identifiers = new Set();
	return Object.freeze(value.map((referenceValue) => {
		const reference = closedLinkedOriginalReference(referenceValue);
		const locatorId = opaqueToken(reference.locatorId, 'Invalid linked-original locator identifier.');
		if (identifiers.has(locatorId)) {
			throw new Error('Linked-original reconciliation contains duplicate locator identifiers.');
		}
		identifiers.add(locatorId);
		const kind = mediaKind(reference.kind);
		if (scope && kind !== scope) throw new TypeError('This linked-original channel requires an audio locator.');
		return Object.freeze({
			kind,
			locatorId,
			locatorRevision: opaqueToken(
				reference.locatorRevision,
				'Invalid linked-original locator revision.',
			),
		});
	}));
}

function closedLinkedOriginalReference(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('A linked-original locator reference is required.');
	}
	const fields = ['kind', 'locatorId', 'locatorRevision'];
	const keys = Reflect.ownKeys(value);
	if (keys.length !== fields.length || keys.some((key) => !fields.includes(key))) {
		throw new TypeError('A linked-original locator reference contains an unsupported field.');
	}
	const output = Object.create(null);
	for (const field of fields) {
		const descriptor = Object.getOwnPropertyDescriptor(value, field);
		if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
			throw new TypeError(`Linked-original locator ${field} must be an enumerable data field.`);
		}
		output[field] = descriptor.value;
	}
	return output;
}

function linkedAudioLocator(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('The linked-audio locator is invalid.');
	}
	const name = audioName(value.name);
	return Object.freeze({
		locatorId: opaqueToken(value.locatorId, 'Invalid linked-audio locator identifier.'),
		locatorRevision: opaqueToken(value.locatorRevision, 'Invalid linked-audio locator revision.'),
		name,
		size: linkedOriginalSize(value.size),
		mimeType: audioMimeType(value.mimeType, name),
		lastModified: nonNegativeSafeInteger(value.lastModified, 'Linked-audio modification time'),
	});
}

function loadedLinkedAudioLocator(value, readProfile) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('The loaded linked-audio locator is invalid.');
	}
	return Object.freeze({
		locatorRevision: opaqueToken(value.locatorRevision, 'Invalid linked-audio locator revision.'),
		descriptor: audioReadDescriptor(value.descriptor, readProfile),
	});
}

function audioReadDescriptor(value, readProfile) {
	if (!value || typeof value !== 'object' || Array.isArray(value)
		|| value.readProfile !== readProfile) {
		throw new TypeError(`Linked-audio reads require a ${readProfile} descriptor.`);
	}
	const id = opaqueToken(value.id, 'Invalid linked-audio read identifier.');
	const name = audioName(value.name);
	return Object.freeze({
		id,
		url: capabilityUrl(value.url, {
			id, name, readProfile,
		}),
		name,
		size: linkedOriginalSize(value.size, readProfile),
		mimeType: audioMimeType(value.mimeType, name),
		readProfile,
		lastModified: nonNegativeSafeInteger(value.lastModified, 'Linked-audio modification time'),
	});
}

function audioName(value) {
	const name = linkedOriginalName(value);
	if (!linkedPcmMimeTypeForPath(name)) throw new TypeError('Invalid linked-audio name.');
	return name;
}

function audioMimeType(value, name) {
	if (typeof value === 'string' && linkedPcmMimeTypeForPath(name) === value) return value;
	throw new TypeError('Invalid linked-audio MIME type.');
}

function mediaKind(value) {
	if (value !== 'audio' && value !== 'video') {
		throw new TypeError('Invalid linked-original media kind.');
	}
	return value;
}
