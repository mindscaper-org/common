/* SPDX-License-Identifier: AGPL-3.0-only */

import type { ScapeAssetDescriptor } from '../scape/archive-envelope.ts';
import { isUnboundInterchangeAudioSource, type UnboundInterchangeAudioSource } from './audio-media-kind.ts';
import { scapeOfflineAudioAsset } from './scape-offline-audio-asset-bytes.ts';

export function assertScapeOfflineAudioAsset(
	source: Record<string, unknown>, asset: ScapeAssetDescriptor,
): asserts source is Record<string, unknown> & UnboundInterchangeAudioSource {
	if (!isUnboundInterchangeAudioSource(source) || source.id !== asset.sourceId || asset.kind !== 'audio') {
		throw new Error('The Scape offline audio reference does not match an intentional offline source.');
	}
	const expected = scapeOfflineAudioAsset(source);
	if (asset.entry !== expected.entry || asset.mimeType !== expected.mimeType || asset.size !== expected.size) {
		throw new Error('The Scape offline audio reference does not match its project source.');
	}
}
