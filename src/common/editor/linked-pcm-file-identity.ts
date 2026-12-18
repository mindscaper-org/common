/* SPDX-License-Identifier: AGPL-3.0-only */

const PCM_MIME_TYPES = {
	aif: 'audio/aiff',
	aifc: 'audio/aiff',
	aiff: 'audio/aiff',
	bw64: 'audio/bw64',
	bwf: 'audio/wav',
	rf64: 'audio/rf64',
	wav: 'audio/wav',
	wave: 'audio/wav',
} as const;

export type LinkedPcmMimeType = typeof PCM_MIME_TYPES[keyof typeof PCM_MIME_TYPES];

export function linkedPcmMimeTypeForName(name: string): LinkedPcmMimeType | null {
	const delimiter = name.lastIndexOf('.');
	if (delimiter <= 0) return null;
	const extension = name.slice(delimiter + 1).toLowerCase();
	return Object.hasOwn(PCM_MIME_TYPES, extension)
		? PCM_MIME_TYPES[extension as keyof typeof PCM_MIME_TYPES]
		: null;
}

export function isLinkedPcmMimeType(value: unknown): value is LinkedPcmMimeType {
	return value === 'audio/aiff' || value === 'audio/bw64' || value === 'audio/rf64' || value === 'audio/wav';
}
