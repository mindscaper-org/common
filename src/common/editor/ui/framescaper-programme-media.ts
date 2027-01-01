/* SPDX-License-Identifier: AGPL-3.0-only */

interface FramescaperProgrammeMediaProject {
	readonly primarySequenceId?: unknown;
	readonly sequences?: readonly { readonly id: unknown; readonly trackIds?: readonly unknown[] }[];
	readonly subsequences?: readonly { readonly sequenceId: unknown; readonly sourceSequenceId: unknown }[];
	readonly tracks?: readonly Readonly<Record<string, unknown>>[];
	readonly clips?: readonly Readonly<Record<string, unknown>>[];
}

/** Limit delivery availability to the programme and its placed sequences. */
export function framescaperProgrammeMedia(project: FramescaperProgrammeMediaProject | null | undefined) {
	if (!project?.sequences || project.sequences.length < 2) return project;
	const primary = project.sequences.find(sequence => sequence.id === project.primarySequenceId);
	if (!primary) return project;
	const children = new Map<unknown, unknown[]>();
	for (const placement of project.subsequences ?? []) {
		const sources = children.get(placement.sequenceId);
		if (sources) sources.push(placement.sourceSequenceId);
		else children.set(placement.sequenceId, [placement.sourceSequenceId]);
	}
	const programme = new Set([primary.id]);
	for (const sequenceId of programme) {
		for (const child of children.get(sequenceId) ?? []) programme.add(child);
	}
	const trackIds = new Set(project.sequences.flatMap(sequence => programme.has(sequence.id) ? sequence.trackIds ?? [] : []));
	return { tracks: project.tracks?.filter(track => trackIds.has(track.id)), clips: project.clips };
}
