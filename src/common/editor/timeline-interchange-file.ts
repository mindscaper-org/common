/* SPDX-License-Identifier: AGPL-3.0-only */

export const TIMELINE_INTERCHANGE_EXTENSIONS = Object.freeze(['.edl', '.otio', '.fcpxml', '.omf', '.omfi', '.aaf', '.adl', '.adl.zip', '.ardour', '.scraft', '.scraftz', '.ptx', '.ptf', '.pts', '.nhsx', '.rpp'] as const);
export const TIMELINE_INTERCHANGE_EXTENSION_LIST = TIMELINE_INTERCHANGE_EXTENSIONS.join(',');

/** A duplicate download may insert its counter before the ZIP suffix. */
export function isAdlPackageFileName(value: unknown): boolean {
	return typeof value === 'string' && /\.adl(?: \([1-9]\d*\))?\.zip$/iu.test(value);
}

export function isTimelineInterchangeFile(value: unknown): boolean {
	return isAdlPackageFileName(value)
		|| (typeof value === 'string' && /\.(?:edl|otio|fcpxml|omfi?|aaf|adl|ardour|scraftz?|pt[fxs]|nhsx|rpp)$/iu.test(value));
}
