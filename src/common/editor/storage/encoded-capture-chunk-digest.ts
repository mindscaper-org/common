/* SPDX-License-Identifier: AGPL-3.0-only */

export async function digestEncodedCaptureChunk(payload: Blob | ArrayBuffer): Promise<string> {
	const bytes = payload instanceof ArrayBuffer ? payload : await payload.arrayBuffer();
	const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
	return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}
