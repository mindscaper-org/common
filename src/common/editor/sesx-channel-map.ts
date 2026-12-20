/* SPDX-License-Identifier: AGPL-3.0-only */

import { attribute, childElements, type XmlElement } from './dawproject-xml.ts';

export type SesxChannelSelection = readonly [number] | readonly [number, number];
export type SesxChannelMap = SesxChannelSelection | 'invalid' | null;

/** Resolve output slots by their authored indices, independent of XML element order. */
export function readSesxChannelMap(clip: XmlElement): SesxChannelMap {
	const maps = childElements(clip, 'channelMap');
	if (!maps.length) return null;
	if (maps.length !== 1) return 'invalid';
	const map = maps[0]!;
	const channels = childElements(map, 'channel');
	if (channels.length < 1 || channels.length > 2 || channels.length !== map.children.length || map.text.trim()
		|| Object.keys(map.attributes).length) return 'invalid';
	const selection: number[] = [];
	for (const channel of channels) {
		if (channel.children.length || channel.text.trim()
			|| Object.keys(channel.attributes).some(name => name !== 'index' && name !== 'sourceIndex')) return 'invalid';
		const index = channelOrdinal(attribute(channel, 'index'));
		const sourceIndex = channelOrdinal(attribute(channel, 'sourceIndex'));
		if (index === null || sourceIndex === null || index >= channels.length || selection[index] !== undefined) return 'invalid';
		selection[index] = sourceIndex;
	}
	return Object.freeze(channels.length === 1 ? [selection[0]!] as const : [selection[0]!, selection[1]!] as const);
}

function channelOrdinal(value: string | null): number | null {
	if (value === null || !/^\d+$/u.test(value.trim())) return null;
	const ordinal = Number(value);
	return Number.isSafeInteger(ordinal) ? ordinal : null;
}

/** Nothing authorizes a downmix for an unspecified wider source. */
export function resolveSesxChannelMap(map: SesxChannelMap, channelCount: number): SesxChannelSelection | null {
	if (map === 'invalid') return null;
	if (map) return map.every(channel => channel < channelCount) ? map : null;
	if (channelCount === 1) return [0];
	return channelCount === 2 ? [0, 1] : null;
}

export function sesxChannelSelectionKey(selection: SesxChannelSelection): string {
	return selection.join(',');
}

export function isSesxIdentityChannelSelection(selection: SesxChannelSelection, channelCount: number): boolean {
	return selection.length === channelCount && selection.every((channel, index) => channel === index);
}
