/* SPDX-License-Identifier: AGPL-3.0-only */
import type { XmlElement } from './dawproject-xml.ts';
import { timelineInterchangeMediaName, type TimelineInterchangeMedia } from './timeline-interchange-types.ts';

export interface ArdourAudioView {
	readonly path: string;
	readonly channelIndices: readonly number[];
	readonly gain: number;
}
type MissingAudioView = Readonly<{ missingRef: string | undefined; gain: number }>;

/** File identity and channel gain are independent in Ardour's source records. */
export function readArdourAudioViews(region: XmlElement, sources: ReadonlyMap<string, XmlElement>): readonly (ArdourAudioView | MissingAudioView)[] {
	const refs = new Map<number, string>();
	for (const [key, ref] of Object.entries(region.attributes)) {
		const slot = /^source-(0|[1-9]\d*)$/u.exec(key);
		if (!slot) continue;
		const index = integer(slot[1], 'source slot');
		refs.set(index, ref);
	}
	const inferredWidth = [...refs.keys()].reduce((width, index) => Math.max(width, index + 1), 1);
	const width = region.attributes.channels ? integer(region.attributes.channels, 'channel count', 1) : inferredWidth;
	if (width > 2 || inferredWidth > width) throw new RangeError('An Ardour audio region requires one or two source channels matching its declared channel count.');
	const views = Array.from({ length: width }, (_, index): ArdourAudioView | MissingAudioView => {
		const ref = refs.get(index) || undefined, source = ref === undefined ? undefined : sources.get(ref);
		if (!source || source.attributes.type === 'midi') return { missingRef: ref, gain: 1 };
		const { name, origin, gain: text } = source.attributes;
		const path = origin && /^(?:[\\/]|[a-z]:[\\/])/iu.test(origin) ? origin : name;
		const value = text === undefined ? 1 : Number(text);
		if (text?.trim() === '' || !Number.isFinite(value) || value < 0) throw new RangeError('Ardour source gain must be finite and non-negative.');
		if (!path?.trim()) return { missingRef: ref, gain: value };
		return { path, channelIndices: [integer(source.attributes.channel ?? '0', 'source channel')], gain: value };
	});
	const [left, right] = views;
	return left && right && 'path' in left && 'path' in right && left.path === right.path && left.gain === right.gain
		? [{ ...left, channelIndices: [...left.channelIndices, ...right.channelIndices] }]
		: views;
}

export function ardourAudioMedia(view: ArdourAudioView | MissingAudioView, title: string, trackId: string,
	regionIndex: number, channelIndex: number): TimelineInterchangeMedia {
	if ('path' in view) {
		const { path, channelIndices } = view;
		return { id: `ardour-audio:${JSON.stringify([path, channelIndices])}`, kind: 'audio', channelIndices,
			path: /[\\/]/u.test(path) ? path : `interchange/${title}/audiofiles/${path}`,
			name: timelineInterchangeMediaName(path), aliases: [path, `sounds/${path}`] };
	}
	const { missingRef } = view;
	return { id: `ardour-audio-missing:${JSON.stringify(missingRef ?? [trackId, regionIndex, channelIndex])}`, kind: 'audio',
		path: '', missingSourceRecord: true, channelCount: 1,
		name: missingRef ? `Missing Ardour audio source ${missingRef}` : 'Missing Ardour audio source' };
}

function integer(value: string | undefined, label: string, minimum = 0): number {
	if (!value || !/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) throw new RangeError(`Ardour ${label} must be a safe integer.`);
	return Number(value);
}
