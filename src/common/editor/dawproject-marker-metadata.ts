/* SPDX-License-Identifier: AGPL-3.0-only */

import { DAWPROJECT_MARKER_METADATA_KEY } from './timeline-annotation.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';

/** Native annotations retain the source format's comment and any RGB outside the editor palette. */
export function dawprojectMarkerExtensions(comment: string | null, color: string | null): Readonly<Record<string, unknown>> {
	if (comment === null && color === null) return {};
	return { [DAWPROJECT_MARKER_METADATA_KEY]: { ...(comment !== null && { comment }), ...(color !== null && { color }) } };
}

export function dawprojectMarkerComment(annotation: Readonly<Record<string, unknown>>): string | null {
	const extensions = record(annotation.opaqueExtensions);
	const metadata = record(extensions[DAWPROJECT_MARKER_METADATA_KEY]);
	return typeof metadata.comment === 'string' ? metadata.comment : null;
}

export function dawprojectMarkerAuthoredColor(annotation: Readonly<Record<string, unknown>>): unknown {
	return record(record(annotation.opaqueExtensions)[DAWPROJECT_MARKER_METADATA_KEY]).color;
}

function record(value: unknown): Readonly<Record<string, unknown>> {
	return isNonArrayObject(value) ? value as Readonly<Record<string, unknown>> : {};
}
