/* SPDX-License-Identifier: AGPL-3.0-only */

import { setLocalizedStatus } from '../../../../../i18n/presentation-message.ts';
import { raceAbortableRead } from '../../../../../foundation/abort-race.ts';
import { EDITOR_PROJECT_TASK_SCOPE } from '../../../shared/lifecycle.ts';
import { desktopReadCapabilityIdFor } from '../../../../desktop-read-capability-registry.ts';
import { withDesktopReadCleanup } from '../../../../desktop-read-materialization.ts';
import { isAdlPackageFileName, isTimelineInterchangeFile } from '../../../../timeline-interchange-file.ts';
import { buildTimelineInterchangeProject } from '../../../../timeline-interchange-project.ts';
import { createCurrentAudioEditorProject } from '../../../../project-current.ts';
import type { NativeProjectServiceRuntime, NativeProjectDocument, NativeProjectFile } from '../../../document/native-project-types.ts';
import type { SesxServiceHelpers } from '../sesx/sesx-service.ts';
import { timelineInterchangeMediaName, type TimelineInterchangeAudioGeometry, type TimelineInterchangeClip, type TimelineInterchangeFormat, type TimelineInterchangeMedia } from '../../../../timeline-interchange-types.ts';
import { decodeBomMarkedUtf16 } from '../../../../bom-marked-text.ts';
import { hasCompleteMatchingPcmAlias } from './timeline-interchange-audio-admission.ts';
import { stageTimelineInterchangeMedia } from './timeline-interchange-media.ts';
import { readResolvedSessionMedia } from '../resolved-session-media-read.ts';
import type { TimelineInterchangeFinalizer } from './timeline-interchange-video.ts';
import type { SoundcraftBundle } from '../../../../soundcraft-bundle.ts';
import { PROTOOLS_MAXIMUM_BYTES } from '../../../../protools-binary.ts';
import { MIDI_FILE_MAX_BYTES } from '../../../../midi-file-types.ts';
import { readTimelineInterchangeMidiFile } from '../../../../timeline-interchange-midi-read.ts';
import { addRationals, compareRationals, type Rational } from '../../../../timeline-time.ts';
import { persistInterchangeMidiSources, withInterchangeMidiSourceLayouts } from './persist-interchange-midi-sources.ts';
import { createTimelineProjectWithinEnvelopeBudget } from './timeline-import-envelope-budget.ts';

const MAXIMUM_TEXT_BYTES = 32 * 1024 * 1024;
const MAXIMUM_BINARY_BYTES = 512 * 1024 * 1024;
const MAXIMUM_MIDI_COMPANION_BYTES = 64 * 1024 * 1024;
const AUDIO_SOURCE_EXTENT_RETRY_FORMATS = new Set<TimelineInterchangeFormat>(['aaf', 'adl', 'edl', 'fcpxml', 'hindenburg', 'omf', 'otio', 'protools']);

export interface TimelineInterchangeOpenOptions {
	readonly mediaFiles?: readonly File[];
	readonly edlRate?: Readonly<{ num: number; den: number }>;
}

export function createTimelineInterchangeService(runtime: NativeProjectServiceRuntime, helpers: SesxServiceHelpers) {
	return Object.freeze({ openInterchange });

	async function openInterchange(file: NativeProjectFile, options: TimelineInterchangeOpenOptions = {}) {
		if (!file || !isTimelineInterchangeFile(file.name)) throw new TypeError('Choose an EDL, OTIO, FCPXML, OMF, AAF, ADL, Ardour, SoundCraft, Pro Tools, Hindenburg or REAPER file.');
		if (runtime.editingBlocked(true)) return undefined;
		const adlPackage = isAdlPackageFileName(file.name);
		const nativeReadId = desktopReadCapabilityIdFor(file);
		// Selecting a ZIP grants the archive itself with no adjacent-media session.
		const sessionReadId = adlPackage ? null : nativeReadId;
		return withDesktopReadCleanup(sessionReadId ? [sessionReadId] : [], id => runtime.fileService.releaseSesxSession?.(id),
			() => importTimeline(file, options, { adlPackage, nativeRead: nativeReadId !== null, sessionReadId }));
	}

	async function importTimeline(file: NativeProjectFile, options: TimelineInterchangeOpenOptions, {
		adlPackage, nativeRead, sessionReadId,
	}: Readonly<{ adlPackage: boolean; nativeRead: boolean; sessionReadId: string | null }>) {
		const operation = helpers.beginProjectTask('timeline-interchange-open');
		const preparation = runtime.lifetime.startTask('timeline-interchange-preparation', { scope: EDITOR_PROJECT_TASK_SCOPE });
		const signal = AbortSignal.any([operation.task.signal, preparation.signal]);
		const assertCurrent = () => { preparation.assertCurrent(); helpers.assertOwnership(operation.task, operation.projectToken); };
		// Native callers retain their scoped file read until its consumer settles.
		const readSignal = nativeRead ? undefined : signal;
		const readBytes = () => raceAbortableRead(() => file.arrayBuffer(), readSignal);
		const persisted: string[] = [];
		const finalizers: TimelineInterchangeFinalizer[] = [];
		let imported: NativeProjectDocument | null = null;
		let activated = false;
		let bundle: SoundcraftBundle | null = null;
		try {
			helpers.beginImport(operation.task);
			setLocalizedStatus(runtime.setStatus, runtime.copy, 'importing');
			const protools = /\.pt[fxs]$/iu.test(file.name);
			const binary = protools || adlPackage || /\.(?:omfi?|aaf|scraftz)$/iu.test(file.name);
			if (file.size > (protools ? PROTOOLS_MAXIMUM_BYTES : binary ? MAXIMUM_BINARY_BYTES : MAXIMUM_TEXT_BYTES)) throw new RangeError('The interchange document exceeds its import size limit.');
			if (/\.scraftz$/iu.test(file.name)) bundle = await (await import('../../../../soundcraft-bundle.ts')).openSoundcraftBundle(file, signal);
			const document = bundle ? bundle.document : adlPackage
				? await (await import('../../../../aes31-package.ts')).readAdlPackage(file, signal)
				: /\.aaf$/iu.test(file.name)
				? (await import('../../../../aaf-import.ts')).parseAafDocument(new Uint8Array(await readBytes()))
				: protools ? (await import('../../../../protools-import.ts')).parseProToolsDocument(new Uint8Array(await readBytes()), { fileName: file.name })
				: binary ? (await import('../../../../omf-import.ts')).parseOmfDocument(new Uint8Array(await readBytes()))
				: (await import('../../../../timeline-interchange-import.ts')).parseTimelineInterchange(file.name, await readTimelineText(file, readSignal, assertCurrent), { edlRate: options.edlRate });
			assertCurrent();
			const media = new Map<string, Readonly<Record<string, unknown>>>();
			const channelMismatches = new Map<string, number>();
			const audioEndsBeforeCuts = new Map<string, TimelineInterchangeAudioGeometry | null>();
			const audioCutBounds = new Map<string, { firstCut: Rational; lastCut: Rational }>();
			const retryShortAudio = AUDIO_SOURCE_EXTENT_RETRY_FORMATS.has(document.format);
			const companionFiles = new Set<File>();
			const stagedSourceIds = new Map<string, string>();
			const midiFiles = new Map<string, Uint8Array>();
			const midiSourceProblems = new Map<string, string>();
			const midiClocks = new Map<string, TimelineInterchangeClip['midiFileTiming']>();
			const inlineMidi = new Set<string>();
			for (const { clips, kind } of document.tracks) for (const clip of clips) {
				if (clip.midi) inlineMidi.add(clip.mediaId);
				if (clip.midiFileTiming && !midiClocks.has(clip.mediaId)) midiClocks.set(clip.mediaId, clip.midiFileTiming);
				if (retryShortAudio && kind === 'audio') {
					const end = addRationals(clip.sourceStart, clip.audioPlayback?.sourceDuration ?? clip.duration);
					const bounds = audioCutBounds.get(clip.mediaId);
					if (!bounds) audioCutBounds.set(clip.mediaId, { firstCut: clip.sourceStart, lastCut: end });
					else {
						if (compareRationals(clip.sourceStart, bounds.firstCut) < 0) bounds.firstCut = clip.sourceStart;
						if (compareRationals(end, bounds.lastCut) > 0) bounds.lastCut = end;
					}
				}
			}
			let midiBytes = 0;
			let mediaRootId: string | undefined;
			let selectedCompanions: ReadonlyMap<string, File | null> | undefined;
			let folderRequested = false;
			for (const reference of document.media) {
				assertCurrent();
				if (reference.missingSourceRecord || inlineMidi.has(reference.id)) continue;
				const bounds = audioCutBounds.get(reference.id);
				const consume = async (blob: Blob, name = reference.name): Promise<boolean> => {
					const midi = reference.midi || reference.kind === 'audio'
						&& String.fromCharCode(...new Uint8Array(await blob.slice(0, 4).arrayBuffer())) === 'MThd';
					assertCurrent();
					if (midi) {
						const skip = (reason: string): false => {
							if (!midiSourceProblems.has(reference.id)) midiSourceProblems.set(reference.id, reason);
							return false;
						};
						if (blob.size > MIDI_FILE_MAX_BYTES) return skip('The MIDI file exceeds the 16 MiB companion limit.');
						if (blob.size > MAXIMUM_MIDI_COMPANION_BYTES - midiBytes) return skip('The MIDI file exceeds the remaining 64 MiB session companion budget.');
						const bytes = new Uint8Array(await blob.arrayBuffer());
						assertCurrent();
						const result = readTimelineInterchangeMidiFile(bytes, document.sampleRate, midiClocks.get(reference.id));
						assertCurrent();
						if (result.kind === 'unavailable') return skip(result.reason);
						midiBytes += bytes.byteLength;
						midiSourceProblems.delete(reference.id);
						audioEndsBeforeCuts.delete(reference.id);
						midiFiles.set(reference.id, bytes);
						return true;
					}
					const decoded = await stageTimelineInterchangeMedia(runtime, helpers, operation, { ...reference, name }, blob, persisted,
						finalizers, bounds?.firstCut);
					if (!decoded) return false;
					if (decoded.kind === 'channel-mismatch') {
						if (!channelMismatches.has(reference.id)) channelMismatches.set(reference.id, decoded.availableChannelCount);
						return false;
					}
					if (decoded.kind === 'audio-ends-before-cuts') {
						const prior = audioEndsBeforeCuts.get(reference.id);
						const { geometry } = decoded;
						if (prior === undefined) audioEndsBeforeCuts.set(reference.id, geometry);
						else if (prior && (prior.sampleRate !== geometry.sampleRate || prior.channelCount !== geometry.channelCount)) audioEndsBeforeCuts.set(reference.id, null);
						return false;
					}
					media.set(reference.id, decoded.source);
					stagedSourceIds.set(reference.id, String(decoded.source.id));
					channelMismatches.delete(reference.id);
					audioEndsBeforeCuts.delete(reference.id);
					midiSourceProblems.delete(reference.id);
					return true;
				};
				if (reference.blob && await consume(reference.blob) || reference.noAuthoredLocator) continue;
				const embedded = bundle ? await bundle.readMedia(reference.path) : null;
				if (embedded && await consume(embedded)) continue;
				let selectedHandled = false;
				let selectedFiles = companionCandidates(reference, selectedCompanions ??= indexCompanionFiles(options.mediaFiles ?? []));
				const [exact, alternate] = selectedFiles;
				if (reference.kind === 'audio' && !reference.midi && exact && alternate && bounds
					&& await hasCompleteMatchingPcmAlias(exact, alternate, { ...bounds, channelIndices: reference.channelIndices,
						chunkFrames: runtime.sourceChunkFrames, signal, assertCurrent })) {
					companionFiles.add(exact);
					selectedFiles = [alternate, exact];
				}
				for (const selected of selectedFiles) {
					companionFiles.add(selected);
					selectedHandled = await consume(selected, selected.name);
					if (selectedHandled) break;
				}
				if (selectedHandled) continue;
				if (sessionReadId && runtime.fileService.resolveSesxMedia && runtime.fileService.withReadDescriptors) {
					const path = lookupPath(reference, document.format === 'reaper');
					if (!path) continue;
					const paths = new Set([path, ...(reference.aliases ?? []).filter(safeBasename)]);
					const trySessionMedia = async (selectedRoot?: string) => {
						for (const relativePath of paths) {
							assertCurrent();
							const resolved = await runtime.fileService.resolveSesxMedia!({ sessionReadId, relativePath,
								...(!!selectedRoot && { mediaRootId: selectedRoot, selectedMediaRootOnly: true }) });
							if (resolved.status !== 'found') continue;
							const descriptor = resolved.descriptor;
							const handled = await readResolvedSessionMedia(runtime.fileService, descriptor, assertCurrent,
								() => runtime.fileService.withReadDescriptors!([descriptor], { signal }, files => files[0] ? consume(files[0], descriptor.name) : false));
							if (handled) return true;
						}
						return false;
					};
					if (await trySessionMedia()) continue;
					if (!folderRequested && runtime.fileService.chooseSesxMediaFolder) {
						assertCurrent();
						folderRequested = true;
						const folder = await runtime.fileService.chooseSesxMediaFolder({ sessionReadId });
						assertCurrent();
						if (folder.status === 'selected') mediaRootId = folder.mediaRootId;
					}
					if (mediaRootId) await trySessionMedia(mediaRootId);
				}
			}
			assertCurrent();
			const plan = buildTimelineInterchangeProject(document, { fileName: file.name, createStableId: runtime.createStableId,
				media, stagedSourceIds, midiFiles, midiSourceProblems, channelMismatches, audioEndsBeforeCuts });
			const layouts = await persistInterchangeMidiSources(runtime, helpers, operation, plan.midiSources, persisted);
			const projectOptions = withInterchangeMidiSourceLayouts(plan.project, layouts);
			assertCurrent();
			const completed = await createTimelineProjectWithinEnvelopeBudget(projectOptions, plan.report, { assertCurrent, load: value => runtime.loadProject(value),
				create: (options) => {
					if (runtime.createImportedProject) return runtime.createImportedProject({ ...options, mixer: plan.production.mixer });
					const created = createCurrentAudioEditorProject(options);
					return runtime.adaptAudacityProject ? runtime.adaptAudacityProject(created, { sendTaps: [], automationLanes: plan.production.automationLanes, mixerGraph: plan.production.mixer }) : runtime.loadProject(created).project;
				},
			});
			imported = completed.project;
			assertCurrent();
			// Project activation retires the outgoing preparation scope itself.
			preparation.finish();
			await runtime.switchProject(imported, { readOnly: false, save: true });
			activated = true;
			operation.task.assertCurrent();
			runtime.projectGeneration.capture(imported.id);
			runtime.state.deliveryReport = completed.report;
			setLocalizedStatus(runtime.setStatus, runtime.copy, 'ui.interchange.imported', undefined, 'success', {
				fallback: 'Timeline imported. Review File > Delivery Report for conversions and missing media.',
			});
			runtime.publishDocumentSnapshot();
			return Object.freeze({ project: imported, report: completed.report, companionFiles: Object.freeze([...companionFiles]) });
		} catch (error) {
			if (!activated && (!imported || runtime.getProject()?.id !== imported.id)) {
				for (const id of persisted) await Promise.resolve(runtime.store.deleteSource(id)).catch(() => undefined);
			}
			throw error;
		} finally {
			try {
				const retained = activated || (imported !== null && runtime.getProject()?.id === imported.id);
				const cleanup = await Promise.allSettled(finalizers.map(finalize => Promise.resolve().then(() => finalize(retained))));
				const failed = cleanup.filter(result => result.status === 'rejected');
				if (failed.length) setLocalizedStatus(runtime.setStatus, runtime.copy, 'ui.interchange.cleanupFailed', undefined, 'error', { fallback: 'Interchange media cleanup failed.' });
			} finally {
				helpers.finishImport(operation.task);
				preparation.finish();
				operation.task.finish();
				await bundle?.close();
			}
		}
	}
}

function indexCompanionFiles(files: readonly File[]) {
	const byName = new Map<string, File | null>();
	for (const file of files) {
		const name = file.name;
		byName.set(name, byName.has(name) ? null : file);
	}
	return byName;
}

function companionCandidates(reference: TimelineInterchangeMedia, files: ReadonlyMap<string, File | null>): readonly File[] {
	if (files.size === 0) return [];
	const basename = timelineInterchangeMediaName(reference.path);
	const pathMatch = files.get(reference.path);
	const basenameMatch = basename === reference.path ? undefined : files.get(basename);
	if (pathMatch === null || basenameMatch === null || (pathMatch && basenameMatch)) return [];
	const exact = pathMatch ?? basenameMatch;
	const matches = exact ? [exact] : [];
	let alias: File | undefined;
	for (const name of new Set([reference.name, ...(reference.aliases ?? [])])) {
		if (name === reference.path || name === basename) continue;
		const candidate = files.get(name);
		if (candidate === undefined) continue;
		if (candidate === null || alias) return matches;
		alias = candidate;
	}
	if (alias) matches.push(alias);
	return matches;
}

function lookupPath(reference: TimelineInterchangeMedia, nativePath = false) {
	let path = reference.path.replaceAll('\\', '/');
	try { if (path.startsWith('file:')) path = decodeURIComponent(new URL(path).pathname); } catch { return null; }
	const parts = path.split('/').filter(part => part !== '.');
	if (path.length <= 4096 && !path.startsWith('/') && !/^[a-z]:/iu.test(path) && !path.includes('://') && parts.length <= 32
		&& parts.every(safeBasename)) return parts.join('/');
	const basename = nativePath ? reference.name : timelineInterchangeMediaName(path);
	return safeBasename(basename) ? basename : safeBasename(reference.name) ? reference.name : null;
}

async function readTimelineText(file: NativeProjectFile, signal: AbortSignal | undefined, assertCurrent: () => void) {
	const prefix = new Uint8Array(await raceAbortableRead(() => file.slice(0, 2).arrayBuffer(), signal));
	assertCurrent();
	if ((prefix[0] === 0xff && prefix[1] === 0xfe) || (prefix[0] === 0xfe && prefix[1] === 0xff)) {
		const bytes = await raceAbortableRead(() => file.arrayBuffer(), signal);
		assertCurrent();
		const decoded = decodeBomMarkedUtf16(bytes);
		if (decoded !== null) return decoded;
	}
	const text = await raceAbortableRead(() => file.text(), signal);
	assertCurrent();
	return text;
}

function safeBasename(value: string) {
	return Boolean(value) && !/[\\/]/u.test(value) && value !== '.' && value !== '..' && value.length <= 255
		&& !/^[a-z]:/iu.test(value) && ![...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}
