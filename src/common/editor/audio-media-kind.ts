/* SPDX-License-Identifier: AGPL-3.0-only */

/** Legacy audio predates the kind discriminator; other media never supplies PCM. */
export function isAudioMediaKind(kind: unknown): kind is 'audio' | undefined {
	return kind === undefined || kind === 'audio';
}

/** An interchange source saved with geometry while its original media was unavailable. */
export function isOfflineInterchangeAudioSource(source: Readonly<{ kind?: unknown; opaqueExtensions?: unknown }> | undefined): boolean {
	if (!source || !isAudioMediaKind(source.kind)) return false;
	const extensions = source.opaqueExtensions;
	if (!extensions || typeof extensions !== 'object' || !('soundscaper.interchange' in extensions)) return false;
	const interchange = extensions['soundscaper.interchange'];
	return Boolean(interchange && typeof interchange === 'object' && 'offline' in interchange && interchange.offline === true);
}
