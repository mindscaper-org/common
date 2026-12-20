/* SPDX-License-Identifier: AGPL-3.0-only */

const EXTENSION = 'org.soundscaper.dawproject-marker/v1';

/** Native annotations retain the source format's comment and any RGB outside the editor palette. */
export function dawprojectMarkerExtensions(comment: string | null, color: string | null): Readonly<Record<string, unknown>> {
	if (comment === null && color === null) return {};
	return { [EXTENSION]: { ...(comment === null ? {} : { comment }), ...(color === null ? {} : { color }) } };
}

export function dawprojectMarkerComment(annotation: Readonly<Record<string, unknown>>): string | null {
	const extensions = record(annotation.opaqueExtensions);
	const metadata = record(extensions[EXTENSION]);
	return typeof metadata.comment === 'string' ? metadata.comment : null;
}

export function dawprojectMarkerAuthoredColor(annotation: Readonly<Record<string, unknown>>): unknown {
	return record(record(annotation.opaqueExtensions)[EXTENSION]).color;
}

export function withoutDawprojectMarkerColor(opaqueExtensions: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
	const metadata = record(opaqueExtensions[EXTENSION]);
	if (!Object.hasOwn(metadata, 'color')) return opaqueExtensions;
	const { color: _color, ...retained } = metadata;
	const extensions = { ...opaqueExtensions };
	if (Object.keys(retained).length) extensions[EXTENSION] = retained;
	else delete extensions[EXTENSION];
	return extensions;
}

function record(value: unknown): Readonly<Record<string, unknown>> {
	return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : {};
}
