/* SPDX-License-Identifier: AGPL-3.0-only */

export const SOUNDSCAPER_AUP4_NATIVE_PLUGIN_STATE_NODE = 'soundscaper-native-plugin-states-v1';

export class AudacityBinaryXmlError extends Error {
	readonly code: string;
	constructor(message: string, code = 'INVALID_BINARY_XML', options?: ErrorOptions) {
		super(message, options);
		this.name = 'AudacityBinaryXmlError';
		this.code = code;
	}
}

export function invalidAudacityUnicode(cause?: unknown): AudacityBinaryXmlError {
	return new AudacityBinaryXmlError('Audacity binary XML contains invalid Unicode.', 'INVALID_STRING', { cause });
}

export function encodeString(value: unknown, charSize: number): Uint8Array<ArrayBuffer> {
	if (charSize === 1) return new TextEncoder().encode(String(value));
	const codePoints = [...String(value)].map((character) => character.codePointAt(0)!);
	const units = charSize === 2
		? Array.from(String(value), (character) => character.codePointAt(0)!).flatMap((point) => point <= 0xffff
			? [point]
			: [0xd800 + ((point - 0x10000) >>> 10), 0xdc00 + ((point - 0x10000) & 0x3ff)])
		: codePoints;
	const bytes = new Uint8Array(units.length * charSize);
	const view = new DataView(bytes.buffer);
	for (let index = 0; index < units.length; index += 1) {
		if (charSize === 2) view.setUint16(index * 2, units[index]!, true);
		else view.setUint32(index * 4, units[index]!, true);
	}
	return bytes;
}

export function decodeString(bytes: Uint8Array, charSize: number): string {
	if (bytes.byteLength % charSize !== 0) throw new AudacityBinaryXmlError('Audacity string length is not aligned to its character width.', 'INVALID_STRING');
	try {
		// The document declares the character width separately. A leading U+FEFF belongs to the field value.
		if (charSize === 1) return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
		if (charSize === 2) return new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch (error) {
		throw invalidAudacityUnicode(error);
	}
	let value = '';
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	for (let offset = 0; offset < bytes.byteLength; offset += 4) {
		const point = view.getUint32(offset, true);
		if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) throw new AudacityBinaryXmlError('Audacity UTF-32 data contains an invalid code point.', 'INVALID_STRING');
		value += String.fromCodePoint(point);
	}
	return value;
}

/** Editing recovery can retain an unreadable name's id until the document proves whether it is used. */
export function decodeDictionaryName(bytes: Uint8Array, charSize: number, allowUnreadableUtf8: boolean): string | null {
	try { return decodeString(bytes, charSize); }
	catch (error: unknown) {
		if (allowUnreadableUtf8 && charSize === 1 && error instanceof AudacityBinaryXmlError && error.code === 'INVALID_STRING') return null;
		throw error;
	}
}
