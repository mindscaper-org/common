/* SPDX-License-Identifier: AGPL-3.0-only */

import { isNonArrayObject } from '../foundation/non-array-object.ts';
import { isEnumerableDataPropertyDescriptor } from '../foundation/data-property-descriptor.ts';

export const SOUNDSCAPER_SOURCE_PROVENANCE_EXTENSION_VERSION = 1;
const MAXIMUM_RECORDING_DEVICE_LABEL_LENGTH = 512;

export interface SoundscaperSourceProvenanceExtensionV1 {
	readonly schemaVersion: typeof SOUNDSCAPER_SOURCE_PROVENANCE_EXTENSION_VERSION;
	readonly recordingDeviceLabels: readonly string[];
}

export interface SourceProvenanceExtensionsV1 {
	readonly soundscaper: SoundscaperSourceProvenanceExtensionV1;
}

/** Capture can proceed without this optional description. */
export function recordingDeviceProvenanceLabel(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const label = value.trim();
	return label && label.length <= MAXIMUM_RECORDING_DEVICE_LABEL_LENGTH ? label : undefined;
}

export function createRecordingDeviceProvenanceExtension(
	value: string | null | undefined,
): SourceProvenanceExtensionsV1 | undefined {
	const label = recordingDeviceProvenanceLabel(value);
	return label ? Object.freeze({
		soundscaper: Object.freeze({
			schemaVersion: SOUNDSCAPER_SOURCE_PROVENANCE_EXTENSION_VERSION,
			recordingDeviceLabels: Object.freeze([label]),
		}),
	}) : undefined;
}

export function normalizeSourceProvenanceExtensions(
	value: unknown,
	name: string,
): SourceProvenanceExtensionsV1 {
	const extensions = closedRecord(value, name, ['soundscaper']);
	const soundscaper = closedRecord(extensions.soundscaper, `${name}.soundscaper`, [
		'schemaVersion', 'recordingDeviceLabels',
	]);
	if (soundscaper.schemaVersion !== SOUNDSCAPER_SOURCE_PROVENANCE_EXTENSION_VERSION) {
		throw new RangeError(
			`${name}.soundscaper.schemaVersion must be ${SOUNDSCAPER_SOURCE_PROVENANCE_EXTENSION_VERSION}.`,
		);
	}
	if (!Array.isArray(soundscaper.recordingDeviceLabels)
		|| Reflect.ownKeys(soundscaper.recordingDeviceLabels).length !== soundscaper.recordingDeviceLabels.length + 1
		|| soundscaper.recordingDeviceLabels.length > 64) {
		throw new TypeError(`${name}.soundscaper.recordingDeviceLabels must be a bounded dense array.`);
	}
	const labels = soundscaper.recordingDeviceLabels.map((value, index) => {
		const label = recordingDeviceProvenanceLabel(value);
		if (!label) throw new RangeError(`${name}.soundscaper.recordingDeviceLabels[${index}] is invalid.`);
		return label;
	});
	if (labels.some((label, index) => labels.indexOf(label) !== index)) {
		throw new RangeError(`${name}.soundscaper.recordingDeviceLabels cannot contain duplicates.`);
	}
	return Object.freeze({
		soundscaper: Object.freeze({
			schemaVersion: SOUNDSCAPER_SOURCE_PROVENANCE_EXTENSION_VERSION,
			recordingDeviceLabels: Object.freeze(labels),
		}),
	});
}

function closedRecord(
	value: unknown,
	name: string,
	keys: readonly string[],
): Readonly<Record<string, unknown>> {
	if (!isNonArrayObject(value)
		|| (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
		throw new TypeError(`${name} must be a plain JSON-compatible object.`);
	}
	const input = value as Readonly<Record<string, unknown>>;
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== 'string' || !keys.includes(key)) throw new TypeError(`${name}.${String(key)} is not supported.`);
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!isEnumerableDataPropertyDescriptor(descriptor)) {
			throw new TypeError(`${name}.${key} must be an enumerable data property.`);
		}
	}
	return input;
}
