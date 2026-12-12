/* SPDX-License-Identifier: AGPL-3.0-only */

const previewFrameRequests = new Set<() => void>();

export function redrawOnVideoPreviewExternalDisplayOpen(requestFrame: () => void): () => void {
	previewFrameRequests.add(requestFrame);
	return () => { previewFrameRequests.delete(requestFrame); };
}

export function requestVideoPreviewForExternalDisplay(): void {
	for (const requestFrame of previewFrameRequests) requestFrame();
}
