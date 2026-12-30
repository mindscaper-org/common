/* SPDX-License-Identifier: AGPL-3.0-only */

import { withWebFileLoadLimitContext } from '../../web-file-limit-failure.ts';
import { isAuditionSessionFileName, partitionWorkspaceFiles } from './workspace-file-routing.js';
import type { SelectedCuePlan, SelectedCueProgram } from '../../cue-companion-program.ts';
import type { SesxOpenOptions } from '../../sesx-format.ts';
import { isTimelineInterchangeFile } from '../../timeline-interchange-file.ts';
import { scaleSampleFrame } from '../../timeline-time.ts';
import { isLegacyAupFile } from '../../controller/shared/app-helpers.ts';
import type { EditorProjectToken } from '../../controller/shared/lifecycle.ts';
import { editorProjectEditSessionKey } from '../project-edit-session-key.ts';
import { isExpectedWorkspaceCancellation } from './scape-open-decision-continuation.ts';
import { isSafeIntegerInRange } from '../../../foundation/safe-integer-range.ts';
import { thrownValueMessage } from '../../../foundation/thrown-value-message.ts';

interface RoutedImportController {
	readonly project?: Readonly<{ id?: unknown; sampleRate?: unknown }> | null;
	captureProjectGeneration?(projectId: string | null): EditorProjectToken;
	readonly actions: Readonly<{
		readonly project: Readonly<{
			importFiles(files: readonly File[], options: Readonly<Record<string, unknown>>): PromiseLike<unknown> | unknown;
			openInterchange?(file: File, options: Readonly<{ mediaFiles: readonly File[] }>): RoutedInterchangeResult | PromiseLike<RoutedInterchangeResult>;
		}>;
		readonly labels: Readonly<{ importFile(file: File): PromiseLike<unknown> | unknown }>;
	}>;
}

type RoutedInterchangeResult = Readonly<{ companionFiles?: readonly File[]; cancelled?: boolean }> | null | undefined;
export type ImportFilesToProjectBin = (files: readonly File[], options: Readonly<{ destination: 'project-bin' }>) => unknown;

/** One load boundary for picker, drop, launch, and desktop file handoff routes. */
export function importWorkspaceRoutedFiles({
	controller, files, importOptions, openProjectFile, projectBinVisible, requestCueImport,
}: Readonly<{
	controller: RoutedImportController;
	files: readonly File[];
	importOptions: Readonly<Record<string, unknown>>;
	openProjectFile(file: File, options?: SesxOpenOptions): PromiseLike<unknown> | unknown;
	projectBinVisible: boolean;
	requestCueImport(file: File, program?: SelectedCueProgram): PromiseLike<unknown> | unknown;
}>): Promise<number> {
	return withWebFileLoadLimitContext(async () => {
		const routed = partitionWorkspaceFiles(files);
		const activeSession = () => editorProjectEditSessionKey(controller, controller.project?.id);
		const outgoing = activeSession();
		const outgoingRate = controller.project?.sampleRate;
		if (routed.media.length === files.length && routed.media.filter(isLegacyAupFile).length > 1) {
			const { planSelectedLegacyAupBatch } = await import('../../aup-legacy-batch-plan.ts');
			const packages = await planSelectedLegacyAupBatch(files, () => {
				if (activeSession() !== outgoing) throw workspaceImportRetired();
				if (importOptions.signal instanceof AbortSignal) importOptions.signal.throwIfAborted();
			});
			if (activeSession() !== outgoing) throw workspaceImportRetired();
			if (packages) {
				let consumed = 0;
				for (const members of packages) {
					const result = await controller.actions.project.importFiles(members, {
						destination: 'auto', projectBinVisible, ...importOptions, legacyCompanionsOnly: true, fileIndexOffset: 0,
					});
					if (!completedLegacyProjectImport(result)) return consumed;
					consumed += members.length;
				}
				return consumed;
			}
		}
		const failures: unknown[] = [];
		const companionMedia = new Set<File>();
		for (const file of routed.projects) {
			const openingSession = activeSession();
			try {
				if (isTimelineInterchangeFile(file.name) && controller.actions.project.openInterchange) {
					const result = await controller.actions.project.openInterchange(file, { mediaFiles: routed.media });
					if (importWasCancelled(result)) return 0;
					for (const companion of result?.companionFiles ?? []) companionMedia.add(companion);
				} else if (routed.projects.length === 1 && isAuditionSessionFileName(file.name)) {
					const result = await openProjectFile(file, {
						mediaFiles: routed.media,
						onCompanion: companion => { companionMedia.add(companion); },
					});
					if (importWasCancelled(result)) return 0;
					if (result && typeof result === 'object' && 'companionFiles' in result && Array.isArray(result.companionFiles)) {
						for (const companion of routed.media) if (result.companionFiles.includes(companion)) companionMedia.add(companion);
					}
				} else if (importWasCancelled(await openProjectFile(file))) return 0;
			} catch (error) {
				if (isExpectedWorkspaceCancellation(error)) throw error;
				if (activeSession() !== openingSession) throw workspaceImportRetired();
				failures.push(error);
			}
		}
		let session = activeSession();
		const assertCurrent = (): void => {
			if (activeSession() !== session) throw workspaceImportRetired();
		};
		const available = routed.media.filter(file => !companionMedia.has(file));
		const cuePlans = new Map<File, SelectedCuePlan>();
		if (available.length && routed.cues.length) {
			const { planSelectedCueProgram, sharedCueCompanionError } = await import('../../cue-companion-program.ts');
			assertCurrent();
			const cueClaims = new Map<File, number>();
			for (const file of routed.cues) {
				const plan = await planSelectedCueProgram(file, available);
				assertCurrent();
				if ('program' in plan && !plan.program) continue;
				cuePlans.set(file, plan);
				for (const companion of plan.companions) {
					companionMedia.add(companion);
					cueClaims.set(companion, (cueClaims.get(companion) ?? 0) + 1);
				}
			}
			for (const [file, plan] of cuePlans) {
				assertCurrent();
				try {
					if ('error' in plan) throw plan.error;
					if (!plan.program) continue;
					if (plan.companions.some(companion => (cueClaims.get(companion) ?? 0) > 1)) {
						throw sharedCueCompanionError();
					}
					const placement = session === outgoing ? importOptions : rebaseImportPlacement(importOptions, outgoingRate, controller.project?.sampleRate);
					const program = typeof placement.timelineStartFrame === 'number'
						? { ...plan.program, timelineStartFrame: placement.timelineStartFrame } : plan.program;
					const result = await requestCueImport(file, program);
					assertCurrent();
					if (result === null || importWasCancelled(result)) return 0;
				} catch (error) {
					assertCurrent();
					if (isExpectedWorkspaceCancellation(error)) throw error;
					failures.push(error);
				}
			}
		}
		const looseMedia = routed.media.filter(file => !companionMedia.has(file));
		if (looseMedia.length) {
			const placement = session === outgoing ? importOptions : rebaseImportPlacement(importOptions, outgoingRate, controller.project?.sampleRate);
			try {
				const result = await controller.actions.project.importFiles(looseMedia, {
					destination: 'auto', projectBinVisible, ...placement,
				});
				if (importWasCancelled(result)) return 0;
			} catch (error) {
				if (isExpectedWorkspaceCancellation(error)) throw error;
				failures.push(error);
			}
			// A legacy project and its selected audio blocks open through the media importer.
			if (looseMedia.some(isLegacyAupFile)) session = activeSession();
		}
		for (const [group, consume] of [
			[routed.labels, (file: File) => controller.actions.labels.importFile(file)],
			[routed.cues.filter(file => !cuePlans.has(file)), requestCueImport],
		] as const) {
			for (const file of group) {
				assertCurrent();
				try {
					const result = await consume(file);
					assertCurrent();
					if (consume === requestCueImport && result === null) return 0;
				}
				catch (error) {
					assertCurrent();
					if (isExpectedWorkspaceCancellation(error)) throw error;
					failures.push(error);
				}
			}
		}
		throwImportFailures(failures);
		return files.length;
	});
}

function workspaceImportRetired(): DOMException {
	return new DOMException('The project changed during file import.', 'AbortError');
}

function rebaseImportPlacement(options: Readonly<Record<string, unknown>>, fromRate: unknown, toRate: unknown) {
	const placement = { ...options };
	delete placement.trackId;
	delete placement.trackIndex;
	delete placement.trackPlacement;
	const frame = placement.timelineStartFrame;
	if (typeof frame === 'number' && isSafeIntegerInRange(frame, 0)
		&& typeof fromRate === 'number' && fromRate > 0 && Number.isSafeInteger(fromRate)
		&& typeof toRate === 'number' && toRate > 0 && Number.isSafeInteger(toRate)) {
		placement.timelineStartFrame = scaleSampleFrame(frame, fromRate, toRate, 'point');
	}
	return placement;
}

function importWasCancelled(result: unknown): boolean {
	return result != null && typeof result === 'object' && 'cancelled' in result && result.cancelled === true;
}

function completedLegacyProjectImport(result: unknown): boolean {
	return result != null && typeof result === 'object' && 'importedFileCount' in result && result.importedFileCount === 1;
}

function throwImportFailures(failures: unknown[]): void {
	if (failures.length === 1) throw failures[0];
	if (failures.length) throw new AggregateError(failures,
		failures.map(error => thrownValueMessage(error)).join('\n'));
}
