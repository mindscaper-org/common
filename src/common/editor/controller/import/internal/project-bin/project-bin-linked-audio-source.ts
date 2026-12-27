/* SPDX-License-Identifier: AGPL-3.0-only */

interface ProjectBinLinkedAudioRelinkSource {
	readonly id: string;
	readonly kind?: string;
	readonly storageKey?: string | null;
	readonly mimeType?: string;
	readonly frameCount?: number;
	readonly channelCount?: number;
	readonly sampleRate?: number;
	readonly originalSampleRate?: number;
}

interface ProjectBinLinkedAudioRelinkClip {
	readonly id: string;
	readonly sourceId: string;
	readonly binItemId?: string | null;
}

export interface ProjectBinLinkedAudioRelinkProject {
	readonly id: string;
	readonly revision: number;
	readonly sources: readonly ProjectBinLinkedAudioRelinkSource[];
	readonly projectBin?: Readonly<{
		readonly clips?: readonly ProjectBinLinkedAudioRelinkClip[];
	}>;
}

export type AudioSource = ProjectBinLinkedAudioRelinkSource & Readonly<{
	kind: 'audio';
	storageKey: string;
	mimeType: string;
	frameCount: number;
	channelCount: number;
	sampleRate: number;
	originalSampleRate: number;
}>;

export function sameAudioSource(current: ProjectBinLinkedAudioRelinkSource | null, source: AudioSource): boolean {
	return current?.kind === 'audio' && current.id === source.id
		&& (current.storageKey || current.id) === (source.storageKey || source.id)
		&& current.frameCount === source.frameCount && current.channelCount === source.channelCount
		&& current.sampleRate === source.sampleRate && current.originalSampleRate === source.originalSampleRate
		&& current.mimeType === source.mimeType;
}

export function projectOwnsAudioSource(project: ProjectBinLinkedAudioRelinkProject, source: AudioSource): boolean {
	for (let index = project.sources.length - 1; index >= 0; index--) {
		const current = project.sources[index]!;
		if (current.id === source.id) return sameAudioSource(current, source);
	}
	return false;
}

export function compoundAudioSource(
	project: ProjectBinLinkedAudioRelinkProject,
	clipId: string,
	required: true,
): AudioSource;
export function compoundAudioSource(
	project: ProjectBinLinkedAudioRelinkProject,
	clipId: string,
	required: false,
): AudioSource | null;
export function compoundAudioSource(
	project: ProjectBinLinkedAudioRelinkProject,
	clipId: string,
	required: boolean,
): AudioSource | null {
	const clips = Array.isArray(project.projectBin?.clips) ? project.projectBin.clips : [];
	const selected = clips.find((clip) => clip.id === clipId);
	if (!selected) {
		if (required) throw new Error('The Project Bin item is unavailable.');
		return null;
	}
	const sourceIds = new Set([selected.sourceId]);
	if (selected.binItemId) {
		for (const clip of clips) {
			if (clip.binItemId === selected.binItemId) sourceIds.add(clip.sourceId);
		}
	}
	let audioSource: AudioSource | null = null;
	// Consume only the selected source IDs, taking the last record for each ID.
	for (let index = project.sources.length - 1; index >= 0 && sourceIds.size > 0; index--) {
		const source = project.sources[index]!;
		if (!sourceIds.delete(source.id) || source.kind !== 'audio') continue;
		if (audioSource) {
			audioSource = null;
			break;
		}
		audioSource = source as AudioSource;
	}
	if (!audioSource && required) throw new Error('The Project Bin item must contain exactly one audio source to relink.');
	return audioSource;
}
