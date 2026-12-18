/* SPDX-License-Identifier: AGPL-3.0-only */

import { decodeBomMarkedUtf16 } from './bom-marked-text.ts';

/** TXT and SubRip accept explicitly marked UTF-16. SubRip also accepts legacy ANSI. */
export function decodeLabelInputText(bytes: Uint8Array | ArrayBuffer, format: 'txt' | 'srt' | 'vtt'): string {
	if (format !== 'vtt') {
		const marked = decodeBomMarkedUtf16(bytes);
		if (marked !== null) return marked;
	}
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch (error) {
		if (format !== 'srt') throw error;
		return new TextDecoder('windows-1252').decode(bytes);
	}
}
