/* SPDX-License-Identifier: AGPL-3.0-only */

import { EXTERNAL_MEDIA_EXTENSION } from './desktop-external-media.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

/** Legacy audio predates the kind discriminator; other media never supplies PCM. */
export function isAudioMediaKind(kind: unknown): kind is 'audio' | undefined {
	return kind === undefined || kind === 'audio';
}

/** A direct binding can keep the authored channel order when the selector is an identity map. */
export function isIdentityInterchangeChannelSelection(indices: unknown): boolean {
	return indices === undefined || (Array.isArray(indices) && indices.every((channel, index) => channel === index));
}

/** An interchange source saved with geometry while its original media was unavailable. */
export function isOfflineInterchangeAudioSource(source: Readonly<{ kind?: unknown; opaqueExtensions?: unknown }> | undefined): boolean {
	if (!source || !isAudioMediaKind(source.kind)) return false;
	const extensions = source.opaqueExtensions;
	if (!extensions || typeof extensions !== 'object' || !('soundscaper.interchange' in extensions)) return false;
	const interchange = extensions['soundscaper.interchange'];
	return Boolean(interchange && typeof interchange === 'object' && 'offline' in interchange && interchange.offline === true);
}

interface InterchangeAudioCandidate {
	readonly kind?: unknown;
	readonly id?: unknown;
	readonly opaqueExtensions?: unknown;
	readonly contentSha256?: unknown;
	readonly frameCount?: unknown;
	readonly channelCount?: unknown;
	readonly sampleRate?: unknown;
}

export interface UnboundInterchangeAudioSource extends InterchangeAudioCandidate {
	readonly id: string;
	readonly opaqueExtensions: Readonly<{ 'soundscaper.interchange': Readonly<{ format: string; offline: true }> }>;
	readonly frameCount: number;
	readonly channelCount: number;
	readonly sampleRate: number;
}

/** Geometry records do not bind audio by a coincident store ID. */
export function isUnboundInterchangeAudioSource(source: InterchangeAudioCandidate | null | undefined): source is UnboundInterchangeAudioSource {
	if (!source || !isOfflineInterchangeAudioSource(source)) return false;
	const extensions = source.opaqueExtensions;
	if (!extensions || typeof extensions !== 'object' || EXTERNAL_MEDIA_EXTENSION in extensions
		|| !('soundscaper.interchange' in extensions)) return false;
	const reference = extensions['soundscaper.interchange'];
	if (!reference || typeof reference !== 'object' || !('format' in reference)
		|| typeof reference.format !== 'string' || !reference.format) return false;
	const hasNativeReference = ('mediaId' in reference && typeof reference.mediaId === 'string' && Boolean(reference.mediaId))
		|| ('path' in reference && typeof reference.path === 'string' && Boolean(reference.path));
	return hasNativeReference && typeof source.id === 'string' && Boolean(source.id)
		&& positiveInteger(source.frameCount) && positiveInteger(source.channelCount) && positiveInteger(source.sampleRate)
		&& source.contentSha256 == null;
}

function positiveInteger(value: unknown): value is number {
	return typeof value === 'number' && isSafeIntegerInRange(value, 1);
}
