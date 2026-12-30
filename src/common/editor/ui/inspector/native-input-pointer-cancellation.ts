/* SPDX-License-Identifier: AGPL-3.0-only */

/** Native form inputs can keep emitting changes after a canceled pointer edit. */
export function createNativeInputPointerCancellation() {
	let held = false;
	let canceled = false;
	let owner: number | null = null;
	return {
		begin(pointerId: number): boolean {
			if (held) return false;
			held = true; canceled = false; owner = pointerId;
			return true;
		},
		resumeKeyboard() { if (!held) canceled = false; },
		cancel() { if (held) canceled = true; },
		allowsPreview() { return !canceled; },
		finish(pointerId: number) {
			if (!held || pointerId !== owner) return false;
			const completed = !canceled;
			held = false; owner = null;
			return completed;
		},
	};
}
