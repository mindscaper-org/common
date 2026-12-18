/* SPDX-License-Identifier: AGPL-3.0-only */

import { basename, isAbsolute } from 'node:path';

import { IPC, READ_PROFILE_LINKED_VIDEO_RANGE_V1 } from './constants.js';
import {
	registerDesktopLinkedAudioLocatorIpc, registerDesktopLinkedOriginalMaintenanceIpc,
} from './linked-audio-locator-ipc.js';
import {
	MAX_LINKED_ORIGINAL_LOCATOR_REFERENCES,
	capabilityUrl, createLinkedOriginalLoadHandler, linkedOriginalName, linkedOriginalSize,
	nonNegativeSafeInteger, opaqueToken, reference, rollbackLocator, strictBoolean,
} from './linked-original-locator-ipc-support.js';
import { acceptsFile, mimeTypeForPath, validateFileChoice } from './validation.js';

const VIDEO_CHOICE = validateFileChoice({ purpose: 'video', multiple: false });

/** Framescaper registers native audio and video originals with a mixed inventory. */
export function registerDesktopLinkedVideoLocatorIpc(options) {
	const { dialog, handle, ownerFor, store, windowFor } = options;
	registerDesktopLinkedAudioLocatorIpc(options);
	registerDesktopLinkedOriginalMaintenanceIpc(options);
	const loadOriginal = createLinkedOriginalLoadHandler(
		options, 'video', READ_PROFILE_LINKED_VIDEO_RANGE_V1, loadedLinkedVideoLocator,
	);
	handle(IPC.chooseLinkedVideoOriginal, async (event) => {
		const owner = reference(ownerFor(event));
		const result = await dialog.showOpenDialog(windowFor(), {
			title: 'Link video original',
			properties: ['openFile'],
			filters: VIDEO_CHOICE.filters,
		});
		const path = selectedVideoPath(result);
		if (path === null) return null;
		const locator = await store.registerPath(path, {
			owner,
			mimeType: mimeTypeForPath(path),
			displayName: basename(path).trim(),
		});
		try {
			return linkedVideoLocator(locator);
		} catch (error) {
			await rollbackLocator(store, locator, owner, error);
		}
	});
	handle(IPC.loadLinkedVideoOriginal, async (event, value) => {
		const request = linkedVideoLoadRequest(value);
		return loadOriginal(event, request, request.playback);
	});
	handle(IPC.reconcileLinkedVideoOriginals, async (event, value) => nonNegativeSafeInteger(
		await store.reconcileStartup(
			linkedVideoReferences(value),
			{ owner: reference(ownerFor(event)), kind: 'video' },
		),
		'Linked-video reconciliation removal count',
	));
	handle(IPC.releaseLinkedVideoOriginal, async (event, value) => {
		const locator = linkedVideoReferences([value])[0];
		return strictBoolean(await store.release(locator.locatorId, {
			owner: reference(ownerFor(event)),
			expectedRevision: locator.locatorRevision,
		}));
	});
}

function selectedVideoPath(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)
		|| typeof value.canceled !== 'boolean' || !Array.isArray(value.filePaths)) {
		throw new TypeError('The linked-video chooser returned an invalid result.');
	}
	if (value.canceled) return null;
	if (value.filePaths.length !== 1 || typeof value.filePaths[0] !== 'string'
		|| !isAbsolute(value.filePaths[0])) {
		throw new TypeError('The linked-video chooser must return a single video path.');
	}
	const path = value.filePaths[0];
	if (!acceptsFile('video', path) || !mimeTypeForPath(path).startsWith('video/')) {
		throw new TypeError('The selected video file type is not allowed.');
	}
	return path;
}

function linkedVideoLoadRequest(value) {
	const request = closedLoadRequest(value);
	if (request.playback !== true && request.playback !== false) {
		throw new TypeError('Linked-video load mode must be a boolean.');
	}
	const expectedRevision = request.expectedRevision === null
		? null
		: opaqueToken(request.expectedRevision, 'Invalid linked-video locator revision.');
	if (request.playback && expectedRevision === null) {
		throw new TypeError('Linked-video playback requires an exact locator revision.');
	}
	return Object.freeze({
		locatorId: opaqueToken(request.locatorId, 'Invalid linked-video locator identifier.'),
		expectedRevision,
		playback: request.playback,
	});
}

function closedLoadRequest(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('A linked-video load request is required.');
	}
	const keys = Reflect.ownKeys(value);
	const fields = ['locatorId', 'expectedRevision', 'playback'];
	if (keys.length !== fields.length || keys.some((key) => !fields.includes(key))) {
		throw new TypeError('A linked-video load request contains an unsupported field.');
	}
	const output = Object.create(null);
	for (const field of fields) {
		const descriptor = Object.getOwnPropertyDescriptor(value, field);
		if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
			throw new TypeError(`Linked-video load ${field} must be an enumerable data field.`);
		}
		output[field] = descriptor.value;
	}
	return output;
}

function linkedVideoReferences(value) {
	if (!Array.isArray(value) || value.length > MAX_LINKED_ORIGINAL_LOCATOR_REFERENCES) {
		throw new RangeError('Linked-video reconciliation reference count exceeds its limit.');
	}
	const identifiers = new Set();
	return Object.freeze(value.map((referenceValue) => {
		const reference = closedReference(referenceValue);
		const locatorId = opaqueToken(reference.locatorId, 'Invalid linked-video locator identifier.');
		if (identifiers.has(locatorId)) {
			throw new Error('Linked-video reconciliation contains duplicate locator identifiers.');
		}
		identifiers.add(locatorId);
		return Object.freeze({
			locatorId,
			locatorRevision: opaqueToken(
				reference.locatorRevision,
				'Invalid linked-video locator revision.',
			),
		});
	}));
}

function closedReference(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('A linked-video locator reference is required.');
	}
	const fields = ['locatorId', 'locatorRevision'];
	const keys = Reflect.ownKeys(value);
	if (keys.length !== fields.length || keys.some((key) => !fields.includes(key))) {
		throw new TypeError('A linked-video locator reference contains an unsupported field.');
	}
	const output = Object.create(null);
	for (const field of fields) {
		const descriptor = Object.getOwnPropertyDescriptor(value, field);
		if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
			throw new TypeError(`Linked-video locator ${field} must be an enumerable data field.`);
		}
		output[field] = descriptor.value;
	}
	return output;
}

function linkedVideoLocator(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('The linked-video locator is invalid.');
	}
	return Object.freeze({
		locatorId: opaqueToken(value.locatorId, 'Invalid linked-video locator identifier.'),
		locatorRevision: opaqueToken(value.locatorRevision, 'Invalid linked-video locator revision.'),
		name: linkedOriginalName(value.name),
		size: linkedOriginalSize(value.size),
		mimeType: videoMimeType(value.mimeType),
		lastModified: nonNegativeSafeInteger(value.lastModified, 'Linked-video modification time'),
	});
}

function loadedLinkedVideoLocator(value, readProfile) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('The loaded linked-video locator is invalid.');
	}
	return Object.freeze({
		locatorRevision: opaqueToken(value.locatorRevision, 'Invalid linked-video locator revision.'),
		descriptor: videoReadDescriptor(value.descriptor, readProfile),
	});
}

function videoReadDescriptor(value, readProfile) {
	if (!value || typeof value !== 'object' || Array.isArray(value)
		|| value.readProfile !== readProfile) {
		throw new TypeError(`Linked-video reads require a ${readProfile} descriptor.`);
	}
	const id = opaqueToken(value.id, 'Invalid linked-video read identifier.');
	const name = linkedOriginalName(value.name);
	const mimeType = videoMimeType(value.mimeType);
	const descriptor = Object.freeze({
		id,
		url: capabilityUrl(value.url, { id, name, readProfile }),
		name,
		size: linkedOriginalSize(value.size, readProfile),
		mimeType,
		readProfile,
		lastModified: nonNegativeSafeInteger(value.lastModified, 'Linked-video modification time'),
	});
	return descriptor;
}

function videoMimeType(value) {
	if (typeof value !== 'string' || value.length > 128
		|| !/^video\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u.test(value)) {
		throw new TypeError('Invalid linked-video MIME type.');
	}
	return value;
}
