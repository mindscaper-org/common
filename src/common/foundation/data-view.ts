/* SPDX-License-Identifier: AGPL-3.0-only */

/** View the input's visible bytes without copying them. */
export function dataViewOf<Buffer extends ArrayBufferLike>(view: ArrayBufferView<Buffer>): DataView<Buffer> {
	return new DataView(view.buffer, view.byteOffset, view.byteLength);
}

/** View the input's visible bytes as unsigned bytes without copying them. */
export function byteViewOf<Buffer extends ArrayBufferLike>(view: ArrayBufferView<Buffer>): Uint8Array<Buffer> {
	return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}
