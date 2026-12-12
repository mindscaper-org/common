/* SPDX-License-Identifier: AGPL-3.0-only */

/** Draw a direct entry with source-over, or accumulate a layer's transition entries. */
export function bindVideoPreviewEntryBlend(
	gl: WebGL2RenderingContext,
	direct: boolean,
	copyCompositedOutput = false,
): void {
	if (direct && copyCompositedOutput) {
		gl.disable(gl.BLEND);
		return;
	}
	gl.enable(gl.BLEND);
	gl.blendEquation(gl.FUNC_ADD);
	const destination = direct ? gl.ONE_MINUS_SRC_ALPHA : gl.ONE;
	gl.blendFuncSeparate(gl.SRC_ALPHA, destination, gl.ONE, destination);
}
