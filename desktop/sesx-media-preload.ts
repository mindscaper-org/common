/* SPDX-License-Identifier: AGPL-3.0-only */

interface RequestValidation {
	nativeRecord(value: unknown, fields: readonly string[], label: string): asserts value is Record<string, unknown>;
	opaqueId(value: unknown, length: number): string;
}

export function normalizeSesxMediaRequest(value: unknown, validation: RequestValidation) {
	const candidate = typeof value === 'object' && value !== null ? value : {};
	const fields = ['sessionReadId', 'relativePath'];
	const hasRoot = Object.hasOwn(candidate, 'mediaRootId');
	const selectedOnly = Object.hasOwn(candidate, 'selectedMediaRootOnly');
	if (hasRoot) fields.push('mediaRootId');
	if (selectedOnly) fields.push('selectedMediaRootOnly');
	validation.nativeRecord(value, fields, 'SESX media request');

	if (selectedOnly && (!hasRoot || value.selectedMediaRootOnly !== true)) {
		throw new TypeError('Selected media root lookup requires a folder grant');
	}
	const relativePath = value.relativePath;
	if (typeof relativePath !== 'string' || !relativePath || relativePath.length > 4096
		|| [...relativePath].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
		|| /^(?:[\\/]|[a-z]:)/iu.test(relativePath) || relativePath.includes('://')
		|| relativePath.replaceAll('\\', '/').split('/').some(part => !part || part === '.' || part === '..' || part.length > 255)) {
		throw new TypeError('SESX media path must be relative');
	}
	return Object.freeze({
		sessionReadId: validation.opaqueId(value.sessionReadId, 64),
		relativePath,
		...(hasRoot ? { mediaRootId: validation.opaqueId(value.mediaRootId, 48) } : {}),
		...(selectedOnly ? { selectedMediaRootOnly: true as const } : {}),
	});
}
