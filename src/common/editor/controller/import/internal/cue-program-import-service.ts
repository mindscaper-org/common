/* SPDX-License-Identifier: AGPL-3.0-only */

import { setLocalizedStatus } from '../../../../i18n/presentation-message.ts';
import { createAddClipCommand, createAddSourceCommand, createAddTrackCommand } from '../../../commands/factories.ts';
import type { AudioEditorCommand } from '../../../commands/protocol.ts';
import { prepareCueAnnotations } from '../../../cue-annotation-commands.ts';
import type { SelectedCueProgram } from '../../../cue-companion-program.ts';
import { AudioEditorCueImportError, type AudioEditorCuePoint, type CueImportDestination } from '../../../cue-import.ts';
import { stripExtension } from '../../shared/app-helpers.ts';
import type { ImportBusyClaim } from '../../shared/import-busy-state.ts';
import { EDITOR_PROJECT_TASK_SCOPE, EditorProjectChangedError, isCurrentAssertion, type EditorControllerLifetime, type EditorProjectToken } from '../../shared/lifecycle.ts';
import type { EditorTaskProgressCoordinator } from '../../shared/task-progress.ts';
import { createCueProgramClock } from './cue-program-clock.ts';
import { normalizeProjectImportTimelineStartFrame } from './project-import-options.ts';
import { claimProtectedSources } from './protected-source-claims.ts';
import { discardStagedAudioImport, type StagedAudioImportCleanup } from './discard-staged-audio-import.ts';
import type { createClipSpreadsheetSourcePreparer } from './prepare-clip-spreadsheet-source.ts';
import { setImportFileProgress } from './import-file-progress.ts';

interface CueProgramProject {
	readonly sampleRate: number;
	readonly primarySequenceId: string;
	readonly timelineAnnotations: readonly unknown[];
	readonly sources: readonly Readonly<{ id: string }>[];
}

interface CueProgramImportDependencies extends StagedAudioImportCleanup {
	readonly lifetime: EditorControllerLifetime;
	readonly taskProgress: Pick<EditorTaskProgressCoordinator, 'begin'>;
	readonly copy: Readonly<{ importing: string; timelineFramesFinite: string; panelMarkers: string; labelsImported: string }>;
	readonly protectedSourceIds: Set<string>;
	getProject(): CueProgramProject | null;
	captureProject(): EditorProjectToken;
	assertProject(token: EditorProjectToken): void;
	editingBlocked(): boolean;
	claimImporting(): ImportBusyClaim;
	publish(): void;
	createId(prefix: string): string;
	prepareAudioSource: ReturnType<typeof createClipSpreadsheetSourcePreparer>;
	commit(command: AudioEditorCommand, selection: Readonly<{ selectTrackId?: string }>): unknown;
	setStatus: Parameters<typeof setLocalizedStatus>[0];
}

/** Use the normal source decoder and publish the programme and its cues as one edit. */
export function createCueProgramImportService(dependencies: CueProgramImportDependencies) {
	return async function importCueProgram(program: SelectedCueProgram, destination: CueImportDestination) {
		dependencies.lifetime.assertActive();
		if (destination !== 'markers' && destination !== 'labels') throw new RangeError('CUE import destination must be markers or labels.');
		const project = dependencies.getProject();
		if (!project || dependencies.editingBlocked()) return null;
		const projectToken = dependencies.captureProject();
		const trackId = dependencies.createId('track');
		const title = program.title.trim() || stripExtension(program.fileName);
		const originFrame = normalizeProjectImportTimelineStartFrame(program.timelineStartFrame ?? 0, dependencies.copy.timelineFramesFinite);
		const nextSegment = createCueProgramClock(originFrame, project.sampleRate);
		const commands: AudioEditorCommand[] = [createAddTrackCommand({ id: trackId, type: 'audio', name: title }, project.sampleRate)];
		const cues: AudioEditorCuePoint[] = [];
		const staged = new Set<string>();
		const releases: Array<() => void> = [];
		const task = dependencies.lifetime.startTask('cue:import-program', { scope: EDITOR_PROJECT_TASK_SCOPE });
		const progress = dependencies.taskProgress.begin('import', dependencies.copy.importing, 0, { key: 'importing' });
		progress.setCancellation(() => task.abort(new DOMException('CUE import was cancelled.', 'AbortError')));
		const importing = dependencies.claimImporting();
		const assertCurrent = () => {
			task.assertCurrent();
			dependencies.assertProject(projectToken);
			if (dependencies.getProject() !== project) throw new EditorProjectChangedError();
		};
		let committed = false;
		try {
			dependencies.publish();
			for (const [index, segment] of program.segments.entries()) {
				assertCurrent();
				setImportFileProgress(progress, dependencies.copy.importing, index, program.segments.length, 0);
				const source = await dependencies.prepareAudioSource(segment.file, {
					signal: task.signal,
					unsupportedFileError: () => new AudioEditorCueImportError(`${segment.file.name} is not a CUE audio file.`, 'CUE_COMPANION_AUDIO'),
					onSourcePrepared(id) {
						staged.add(id);
						releases.push(claimProtectedSources([id], dependencies.protectedSourceIds));
					},
				});
				assertCurrent();
				const { frameCount, sampleRate } = source;
				if (!staged.has(source.id) || !frameCount || !sampleRate) throw new Error('The CUE companion has no admitted PCM extent.');
				const { startFrame, durationFrames, cueFrame } = nextSegment(segment.file.name, frameCount, sampleRate);
				for (const track of segment.tracks) {
					cues.push({ number: track.number, title: track.title, performer: track.performer, positionFrame: cueFrame(track.indexCdFrames) });
				}
				commands.push(createAddSourceCommand(source), createAddClipCommand(trackId, {
					id: dependencies.createId('clip'), sourceId: source.id, title: stripExtension(source.name),
					timelineStartFrame: startFrame, sourceStartFrame: 0, sourceDurationFrames: frameCount, durationFrames,
				}));
				progress.update(1);
			}
			const annotations = prepareCueAnnotations({ title, performer: program.performer, cues }, destination, project, title, dependencies.createId);
			importing.finish();
			assertCurrent();
			if (dependencies.editingBlocked()) throw new EditorProjectChangedError();
			await dependencies.commit({ type: 'batch', commands: [...commands, ...annotations.commands] }, {
				selectTrackId: annotations.trackId ?? trackId,
			});
			committed = true;
			const count = cues.length;
			if (isCurrentAssertion(() => dependencies.assertProject(projectToken))) {
				if (destination === 'markers') setLocalizedStatus(dependencies.setStatus, dependencies.copy, 'panelMarkers', undefined, 'success', { suffix: `: ${String(count)}` });
				else {
					const hasPerformers = Boolean(program.performer || cues.some(cue => cue.performer));
					setLocalizedStatus(dependencies.setStatus, dependencies.copy, hasPerformers ? 'cueLabelsImportedWithoutPerformers' : 'labelsImported',
						{ count: String(count) }, hasPerformers ? 'info' : 'success');
				}
			}
			return Object.freeze({ destination, count, trackId: annotations.trackId });
		} catch (error) {
			if (!committed) {
				const liveSourceIds = new Set(dependencies.getProject()?.sources.map(source => source.id));
				const unadopted = new Set([...staged].filter(id => !liveSourceIds.has(id)));
				const failures = await discardStagedAudioImport(unadopted, dependencies);
				if (failures.length) throw new AggregateError([error, ...failures], 'CUE import and staged media cleanup both failed.', { cause: error });
			}
			throw error;
		} finally {
			for (const release of releases) release();
			importing.finish();
			if (!dependencies.lifetime.inactive) dependencies.publish();
			progress.finish();
			task.finish();
		}
	};
}
