/* SPDX-License-Identifier: AGPL-3.0-only */

/** Keep source recovery subordinate to the transport gesture or command that requested it. */
export function createTransportSourceRecovery<Project>({
	getProject, hasMissingTimelineSources, recoverOfflineTimelineSources, missingSourceError,
}: Readonly<{
	getProject(): Project | null;
	hasMissingTimelineSources(): boolean;
	recoverOfflineTimelineSources(signal: AbortSignal): Promise<void>;
	missingSourceError(): Error;
}>) {
	let pending: AbortController | null = null;
	function prepareSources(signal: AbortSignal): boolean | Promise<boolean> {
		if (!hasMissingTimelineSources()) return true;
		return recoverOfflineTimelineSources(signal).then(() => !hasMissingTimelineSources());
	}
	return {
		prepareSources,
		cancel(): boolean {
			const attempt = pending;
			pending = null;
			attempt?.abort();
			return Boolean(attempt);
		},
		async recover(): Promise<boolean> {
			const project = getProject();
			const attempt = new AbortController();
			pending = attempt;
			const current = () => !attempt.signal.aborted && getProject() === project;
			try {
				await recoverOfflineTimelineSources(attempt.signal);
				if (!current()) return false;
				if (hasMissingTimelineSources()) throw missingSourceError();
				return true;
			} catch (error) {
				if (!current() || (error instanceof Error && error.name === 'AbortError')) return false;
				throw error;
			} finally {
				if (pending === attempt) pending = null;
			}
		},
	};
}
