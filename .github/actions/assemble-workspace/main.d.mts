/* SPDX-License-Identifier: AGPL-3.0-only */

export function materializeWorkspaceRevision(directory: string, revision: string, sources?: string): boolean;
export function assembleWorkspace(options: {
	root: string;
	output: string;
	sources?: string;
	ci?: boolean;
	event?: { before?: string; pull_request?: { base?: { sha?: string } } };
}): { output: string; revision: string };
