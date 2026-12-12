/* SPDX-License-Identifier: AGPL-3.0-only */

import type { SaxesTagNS } from 'saxes';
import { interchangeError, type VideoCaptionInterchangeError } from './video-caption-interchange-contract-v27.ts';

export const TT = 'http://www.w3.org/ns/ttml';
export const TTP = 'http://www.w3.org/ns/ttml#parameter';
export const TTS = 'http://www.w3.org/ns/ttml#styling';
export const TTM = 'http://www.w3.org/ns/ttml#metadata';
export const XML = 'http://www.w3.org/XML/1998/namespace';
const XMLNS = 'http://www.w3.org/2000/xmlns/';
export const IMSC_TEXT_PROFILE = 'http://www.w3.org/ns/ttml/profile/imsc1.1/text';
const PASSIVE_NAMESPACES = new Set([TT, TTP, TTS, TTM, XML]);

export type FrameKind = 'tt' | 'head' | 'metadata' | 'title' | 'agent' | 'name'
	| 'styling' | 'style' | 'layout' | 'region' | 'body' | 'div' | 'p' | 'span' | 'br';

const IMSC_ELEMENT_KINDS: Readonly<Record<string, FrameKind | undefined>> = Object.freeze({
	[`${TT}|tt`]: 'tt', [`${TT}|head`]: 'head', [`${TT}|metadata`]: 'metadata',
	[`${TTM}|title`]: 'title', [`${TTM}|agent`]: 'agent', [`${TTM}|name`]: 'name',
	[`${TT}|styling`]: 'styling', [`${TT}|style`]: 'style', [`${TT}|layout`]: 'layout',
	[`${TT}|region`]: 'region', [`${TT}|body`]: 'body', [`${TT}|div`]: 'div',
	[`${TT}|p`]: 'p', [`${TT}|span`]: 'span', [`${TT}|br`]: 'br',
});

const IMSC_ELEMENT_PARENTS: Readonly<Record<FrameKind, readonly (FrameKind | null)[]>> = Object.freeze({
	tt: [null], head: ['tt'], metadata: ['head'], title: ['metadata'], agent: ['metadata'],
	name: ['agent'], styling: ['head'], style: ['styling'], layout: ['head'], region: ['layout'],
	body: ['tt'], div: ['body'], p: ['div'], span: ['p'], br: ['p', 'span'],
});

const IMSC_ELEMENT_ATTRIBUTES: Readonly<Record<FrameKind, readonly string[]>> = Object.freeze({
	tt: [key(TTP, 'contentProfiles'), key(TTP, 'profile'), key(TTP, 'timeBase'), key(TTP, 'tickRate'), key(XML, 'id'), key(XML, 'lang'), key(XML, 'space')],
	head: [], metadata: [], title: [], styling: [], layout: [], body: [], div: [], name: [], br: [],
	agent: [key(XML, 'id'), key('', 'type')],
	style: [key(XML, 'id'), key(TTS, 'fontFamily'), key(TTS, 'fontSize'), key(TTS, 'color'), key(TTS, 'backgroundColor'), key(TTS, 'fontWeight'), key(TTS, 'fontStyle'), key(TTS, 'textDecoration'), key(TTS, 'textAlign')],
	region: [key(XML, 'id'), key(TTS, 'origin'), key(TTS, 'extent'), key(TTS, 'displayAlign')],
	p: [key(XML, 'id'), key('', 'begin'), key('', 'end'), key('', 'style'), key('', 'region'), key(TTM, 'agent'), key(XML, 'space')],
	span: [key('', 'begin'), key('', 'end'), key(XML, 'space')],
});

export function imscKind(tag: SaxesTagNS): FrameKind {
	const kind = IMSC_ELEMENT_KINDS[key(tag.uri, tag.local)];
	if (!kind) throw activeContent(`Element ${tag.name} is outside the passive IMSC subset.`);
	return kind;
}

export function assertHierarchy(kind: FrameKind, parent: FrameKind | null): void {
	if (!IMSC_ELEMENT_PARENTS[kind].includes(parent)) throw activeContent(`IMSC ${kind} is not allowed inside ${parent ?? 'the document'}.`);
}

export function isSingletonElement(kind: FrameKind): boolean {
	return kind === 'tt' || kind === 'head' || kind === 'metadata' || kind === 'styling'
		|| kind === 'layout' || kind === 'body' || kind === 'div';
}

export function validateAttributes(tag: SaxesTagNS, kind: FrameKind): void {
	for (const candidate of Object.values(tag.attributes)) {
		if (candidate.uri === XMLNS) {
			if (!PASSIVE_NAMESPACES.has(candidate.value)) throw activeContent(`Namespace ${candidate.value} is outside the passive IMSC subset.`);
			continue;
		}
		if (!IMSC_ELEMENT_ATTRIBUTES[kind].includes(key(candidate.uri, candidate.local))) {
			throw activeContent(`Attribute ${candidate.name} is outside the passive IMSC subset.`);
		}
	}
}

function key(uri: string, local: string): string {
	return `${uri}|${local}`;
}

export function activeContent(message: string): VideoCaptionInterchangeError {
	return interchangeError(message, 'ACTIVE_CONTENT');
}
