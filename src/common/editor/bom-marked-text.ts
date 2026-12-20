/* SPDX-License-Identifier: AGPL-3.0-only */

/** Decode explicitly marked UTF-16 before legacy ANSI fallback sees its BOM. */
export function decodeBomMarkedUtf16(input: Uint8Array | ArrayBuffer): string | null {
	const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
	const encoding = bomMarkedUtf16Encoding(bytes);
	return encoding === null ? null : new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

export function bomMarkedUtf16Encoding(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | null {
	return bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
		: bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
}

/** Give an explicit UTF-16 BOM priority over the usual UTF-8 File read. */
export async function readTextFileWithBom(file: Blob): Promise<string> {
	const encoding = bomMarkedUtf16Encoding(new Uint8Array(await file.slice(0, 2).arrayBuffer()));
	return encoding === null ? await file.text() : new TextDecoder(encoding, { fatal: true }).decode(await file.arrayBuffer());
}
