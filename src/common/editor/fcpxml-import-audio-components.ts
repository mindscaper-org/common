/* SPDX-License-Identifier: AGPL-3.0-only */
import type { XmlElement } from './dawproject-xml.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

export type FcpxmlAudioComponentState = 'muted' | 'omitted' | null;

/** Component mixes need per-channel/range routing; a raw source must never replace them. */
export function fcpxmlAudioComponentState(node: XmlElement): FcpxmlAudioComponentState {
	const components = node.children.filter(child => child.name === 'audio-channel-source' || child.name === 'audio-role-source');
	if (!components.length) return null;
	return components.every(component => component.attributes.enabled === '0' || component.attributes.active === '0') ? 'muted' : 'omitted';
}

/** A simple selection of channels in the first source can be staged as its own PCM. */
export function fcpxmlAudioChannelSelection(node: XmlElement, assetAudioSources: string | undefined): readonly number[] | 'omitted' | null {
	if (node.name !== 'audio') return null;
	const { srcID, srcCh, outCh } = node.attributes;
	if (outCh !== undefined || Number(srcID ?? 1) !== 1 || ((srcID !== undefined || srcCh !== undefined) && Number(assetAudioSources) > 1)) return 'omitted';
	if (srcCh === undefined) return null;
	const channels = srcCh.split(',').map(value => Number(value.trim()) - 1);
	return channels.length > 64 || channels.some(value => !isSafeIntegerInRange(value, 0, 63)) ? 'omitted' : channels;
}
