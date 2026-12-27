/* SPDX-License-Identifier: AGPL-3.0-only */

import { isOfflineInterchangeAudioSource, isUnboundInterchangeAudioSource } from '../../audio-media-kind.ts';
import { raceAbortableRead } from '../../../foundation/abort-race.ts';
import { isGeneratedMidiSource } from '../../storage/midi-source.ts';
import { LinkedOriginalRegistryUnavailableError } from '../../storage/linked-original-registry-unavailable.ts';
import { loadOptionalWaveformPeaks, saveOptionalWaveformPeaks } from './internal/optional-waveform-cache.ts';
import { isUnsupportedNativeAudioBuffer } from '../../source-pcm-contract.ts';
import { localizedErrorMessage, publishLocalizedStatus } from '../../../i18n/presentation-message.ts';
import {
	createPreparedProjectSources,
	type PreparedProjectSourceEntry,
	type PreparedProjectSourceInputs,
	type PreparedRequiredProjectSources,
} from './internal/prepared-project-sources.ts';
import { createSourceChunkProviderRegistration } from './internal/source-chunk-provider-registration.ts';
import { resolveProductAudioChunkProvider } from './internal/product-audio-source-provider.ts';
import { storedChunkProviderStorageKey } from './source-audio.ts';
import { createWaveformPcmWindowRequester } from './internal/waveform-pcm-window-service.ts';
import { createWaveformPcmWindowCache } from './internal/waveform-pcm-window-cache.ts';
import type {
	ActivateStoredSourceOptions,
	SourceLifecycleLoadOptions,
	SourceLifecycleProject,
	SourceLifecycleServiceRuntime,
	SourceLifecycleSource,
	SourceLifecycleWaveformPeakRequest,
	SourceLifecycleWaveformPeakWindow,
} from './internal/source-lifecycle-types.d.ts';

export type {
	PreparedProjectSourceInputs,
	PreparedRequiredProjectSources,
} from './internal/prepared-project-sources.ts';
export type {
	ActivateStoredSourceOptions,
	SourceLifecycleAudioBuffer,
	SourceLifecycleBufferCache,
	SourceLifecycleClip,
	SourceLifecycleCopy,
	SourceLifecycleEngine,
	SourceLifecycleLoadOptions,
	SourceLifecycleMetadata,
	SourceLifecycleProject,
	SourceLifecycleServiceRuntime,
	SourceLifecycleSource,
	SourceLifecycleState,
	SourceLifecycleStore,
	SourceLifecycleWaveformPeakRequest,
	SourceLifecycleWaveformPeakWindow,
	SourceLifecycleWaveformPcmRequest,
	SourceLifecycleWaveformPcmWindow,
} from './internal/source-lifecycle-types.d.ts';

function throwIfSourceLoadAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason;
}

function hasWaveformPeakLevels<Value>(
	value: Value | null | undefined,
): value is Value & Readonly<{ levels: unknown }> {
	return typeof value === 'object' && value !== null && 'levels' in value
		&& Boolean((value as Readonly<{ levels?: unknown }>).levels);
}

import {
	assertRequiredSourceBuffer,
	assertRequiredSourceMetadata,
	requiredAudioSourceIdSet,
	requiredVideoSourceIdSet,
	sourceIdSet,
} from './internal/required-source-admission.ts';
import { createOfflineTimelineSourceRecovery } from './internal/offline-timeline-sources.ts';

export function createSourceLifecycleService<
	Buffer,
	Project extends SourceLifecycleProject = SourceLifecycleProject,
	Provider = unknown,
	Peaks = unknown,
	Metadata = unknown,
>(runtime: SourceLifecycleServiceRuntime<Buffer, Project, Provider, Peaks, Metadata>) {
	const {
		SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES, activateVideoSource, allProjectClips,
		audioBufferChannels,
		clipWaveformPeakRequests = new Map<string, SourceLifecycleWaveformPeakRequest>(),
		clipWaveformPeakWindows = new Map<string, SourceLifecycleWaveformPeakWindow>(),
		clipWaveformPcmRequests, copy,
		clipWaveformPcmWindows = createWaveformPcmWindowCache(
			runtime.MAXIMUM_WAVEFORM_PCM_WINDOW_ENTRIES, runtime.MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES),
		createStoredChunkProviderCandidate: buildStoredChunkProviderCandidate,
		engine, generateStoredWaveformPeaks, generateWaveformPeaks,
		legacyPeakCacheKey, peakCacheKey,
		offlineLinkedSourceIds,
		readStoredAudioBuffer,
		setStatus, sourceAudioBufferBytes, sourceBuffers, sourceChunkProviders,
		sourcePcmBytes, sourcePeaks, state, store,
		waveformPeaksHaveRms,
	} = runtime;

	const {
		createStoredChunkProviderCandidate, forgetChunkProvider,
		registerStoredChunkProvider, retireSourceChunkProvider,
	} = createSourceChunkProviderRegistration({
		createStoredChunkProviderCandidate: buildStoredChunkProviderCandidate,
		engine,
		sourceChunkProviders,
	});

	// An import can cache PCM before the first stored provider is ready.
	const bufferStorageKeys = new WeakMap<object, string>();
	function cacheSourceBuffer(sourceId: string, buffer: Buffer, storageKey = sourceId) {
		if (!buffer || sourceAudioBufferBytes(buffer) > SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES) {
			sourceBuffers.delete(sourceId);
			return false;
		}
		if (sourceBuffers.setIfFits(sourceId, buffer)) {
			if (typeof buffer === 'object') bufferStorageKeys.set(buffer, storageKey);
			return true;
		}
		sourceBuffers.delete(sourceId);
		return false;
	}
	function bufferHasDifferentStorage(buffer: Buffer | undefined, storageKey: string): boolean {
		const key = buffer && typeof buffer === 'object' ? bufferStorageKeys.get(buffer) : undefined;
		return key !== undefined && key !== storageKey;
	}
	async function activateProductAudioSource(project: Project, source: SourceLifecycleSource, signal?: AbortSignal, assertCurrent?: () => void): Promise<boolean> {
		return Boolean(await resolveProductAudioChunkProvider(runtime, project, source, {
			signal, assertCurrent,
			publish(provider) {
				sourceChunkProviders.set(source.id, provider); sourceBuffers.delete(source.id);
				state.missingSourceIds.delete(source.id); engine.setChunkSources?.(sourceChunkProviders);
			},
		}));
	}

	function keepSourceOffline(source: SourceLifecycleSource, required: boolean): boolean {
		if (!isUnboundInterchangeAudioSource(source)) return false;
		if (required) assertRequiredSourceMetadata(source, null);
		forgetChunkProvider(source.id);
		sourceBuffers.delete(source.id);
		sourcePeaks.delete(source.id);
		state.missingSourceIds.add(source.id);
		return true;
	}

	const requestWaveformPcmWindow = createWaveformPcmWindowRequester({
		...runtime, clipWaveformPeakRequests, clipWaveformPeakWindows, clipWaveformPcmWindows,
	}, registerStoredChunkProvider);
	function clearWaveformPcmWindows() {
		for (const request of clipWaveformPeakRequests.values()) request.abort();
		clipWaveformPeakWindows.clear();
		clipWaveformPeakRequests.clear();
		clipWaveformPcmWindows.clear();
		clipWaveformPcmRequests.clear();
	}

	async function invalidateSourceRuntime(sourceId: string): Promise<void> {
		sourceBuffers.delete(sourceId);
		sourcePeaks.delete(sourceId);
		for (const [cacheKey, window] of clipWaveformPcmWindows) {
			if (window?.sourceId === sourceId) clipWaveformPcmWindows.delete(cacheKey);
		}
		for (const [cacheKey, request] of clipWaveformPcmRequests) {
			if (request?.sourceId === sourceId) clipWaveformPcmRequests.delete(cacheKey);
		}
		for (const [cacheKey, window] of clipWaveformPeakWindows) {
			if (window.sourceId === sourceId) clipWaveformPeakWindows.delete(cacheKey);
		}
		for (const [cacheKey, request] of clipWaveformPeakRequests) {
			if (request.sourceId !== sourceId) continue;
			request.abort();
			clipWaveformPeakRequests.delete(cacheKey);
		}
		await store.deleteAnalysis?.(peakCacheKey(sourceId));
	}

	async function loadProjectSources(project: Project, options: SourceLifecycleLoadOptions = {}) {
		throwIfSourceLoadAborted(options.signal);
		if (!options.onlyRequiredAudioSources) offlineLinkedSourceIds?.clear();
		const requiredSourceIds = requiredAudioSourceIdSet(project, options);
		const requiredVideoSourceIds = requiredVideoSourceIdSet(project, options);
		const excludedSourceIds = sourceIdSet(options.excludedAudioSourceIds ?? [], 'excluded audio source');
		const usedSourceIds = options.onlyRequiredAudioSources
			? new Set<string>()
			: new Set<string>([
				...allProjectClips(project).map((clip) => clip.sourceId),
				...(project.takeGroups ?? []).flatMap((group) => group.takes.map((take) => take.sourceId)),
			]);
		for (const sourceId of excludedSourceIds) usedSourceIds.delete(sourceId);
		for (const sourceId of requiredSourceIds) usedSourceIds.add(sourceId);
		for (const sourceId of requiredVideoSourceIds) usedSourceIds.add(sourceId);
		const transientBuffers = new Map<string, Buffer>();
		if (!usedSourceIds.size) return transientBuffers;
		let context: unknown = null;
		for (const source of project.sources.filter((candidate) => usedSourceIds.has(candidate.id))) {
			const required = requiredSourceIds.has(source.id) || requiredVideoSourceIds.has(source.id);
			try {
				if (source.kind === 'video') {
					await raceAbortableRead(() => activateVideoSource(source, { signal: options.signal }), options.signal);
					throwIfSourceLoadAborted(options.signal);
					continue;
				}
				// Maintained still, generator, and image bodies are resolved by the visual
				// service. Treating them as PCM made a valid visual-only project look
				// like it had missing local audio and incorrectly fenced video export.
				if (source.kind === 'still' || source.kind === 'generator' || source.kind === 'image') continue;
				if (keepSourceOffline(source, required)) continue;
				if (runtime.resolveProductAudioSource && await activateProductAudioSource(project, source, options.signal)) continue;
				const metadata = await raceAbortableRead(
					() => store.getSourceMetadata(source.storageKey || source.id),
					options.signal,
				);
				throwIfSourceLoadAborted(options.signal);
				if (required) assertRequiredSourceMetadata(source, metadata);
				if (metadata == null && isOfflineInterchangeAudioSource(source)) {
					state.missingSourceIds.add(source.id);
					continue;
				}
				if (isGeneratedMidiSource(metadata)) {
					if (!registerStoredChunkProvider(source, metadata)) throw new Error(`MIDI source ${source.id} has no playable chunk provider.`);
					sourceBuffers.delete(source.id);
					continue;
				}
				const requiresChunkStream = sourcePcmBytes(source) > SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES;
				if (required) {
					if (requiresChunkStream) {
						if (!registerStoredChunkProvider(source, metadata)) {
							if (!options.onlyRequiredAudioSources) {
								forgetChunkProvider(source.id);
								sourceBuffers.delete(source.id);
							}
							throw new Error(`Required rendered fallback source ${source.id} has no playable chunk provider.`);
						}
						sourceBuffers.delete(source.id);
						continue;
					}
					context ??= await raceAbortableRead(
						() => engine.getAudioContext?.({ resume: false }),
						options.signal,
					);
					throwIfSourceLoadAborted(options.signal);
					const buffer = await raceAbortableRead(
						() => readStoredAudioBuffer(store, source, context),
						options.signal,
					);
					throwIfSourceLoadAborted(options.signal);
					if (buffer == null) throw new Error(`Required rendered fallback source ${source.id} is unavailable.`);
					assertRequiredSourceBuffer(source, buffer);
					forgetChunkProvider(source.id);
					sourceBuffers.delete(source.id);
					cacheSourceBuffer(source.id, buffer, source.storageKey);
					transientBuffers.set(source.id, buffer);
					continue;
				}
				const chunkProvider = registerStoredChunkProvider(source, metadata);
				let useChunkStream = Boolean(chunkProvider) && requiresChunkStream;
				let peaks = await raceAbortableRead(
					() => loadOptionalWaveformPeaks(() => store.loadAnalysis(peakCacheKey(source.id))),
					options.signal,
				);
				throwIfSourceLoadAborted(options.signal);
				let buffer: Buffer | null | undefined = null;
				if (!useChunkStream) {
					context ??= await raceAbortableRead(() => engine.getAudioContext?.({ resume: false }), options.signal);
					throwIfSourceLoadAborted(options.signal);
					try {
						const cached = sourceBuffers.get(source.id);
						buffer = cached && !bufferHasDifferentStorage(cached, source.storageKey || source.id) ? cached : await raceAbortableRead(
							() => readStoredAudioBuffer(store, source, context), options.signal,
						);
					} catch (error) {
						if (!chunkProvider || !isUnsupportedNativeAudioBuffer(error)) throw error;
						useChunkStream = true;
					}
					throwIfSourceLoadAborted(options.signal);
				}
				if (useChunkStream) {
					sourceBuffers.delete(source.id);
					if (!waveformPeaksHaveRms(peaks, source)) {
						peaks = await generateStoredWaveformPeaks(store, source, copy);
						const generatedPeaks = peaks;
						await saveOptionalWaveformPeaks(() => store.saveAnalysis(peakCacheKey(source.id), generatedPeaks));
					}
				} else {
					if (!buffer) continue;
					cacheSourceBuffer(source.id, buffer, source.storageKey);
					if (!chunkProvider) transientBuffers.set(source.id, buffer);
					if (!waveformPeaksHaveRms(peaks, source)) {
						peaks = await generateWaveformPeaks(audioBufferChannels(buffer), copy);
						const generatedPeaks = peaks;
						await saveOptionalWaveformPeaks(() => store.saveAnalysis(peakCacheKey(source.id), generatedPeaks));
					}
				}
				await Promise.resolve(store.deleteAnalysis?.(legacyPeakCacheKey(source.id))).catch(() => undefined);
				if (hasWaveformPeakLevels(peaks)) sourcePeaks.set(source.id, peaks);
			} catch (error) {
				throwIfSourceLoadAborted(options.signal);
				if (options.onlyRequiredAudioSources) throw error;
				state.missingSourceIds.add(source.id);
				if (!required && offlineLinkedSourceIds && error instanceof LinkedOriginalRegistryUnavailableError) {
					// The video lookup already checks its project binding. Audio reads can start from storage aliases.
					const binding = source.kind === 'video' || await raceAbortableRead(
						() => store.getLinkedAudioOriginalMetadata?.(project.id, source), options.signal,
					).catch(() => null);
					throwIfSourceLoadAborted(options.signal);
					if (binding) {
						offlineLinkedSourceIds.add(source.id);
						continue;
					}
				}
				const message = (error as Readonly<{ message?: string }> | null)?.message || String(error);
				publishLocalizedStatus(setStatus, `${source.name}: ${message}`, { key: 'ui.sourceStatus.loadFailed', parameters: { name: String(source.name), message: localizedErrorMessage(error) ?? message } }, 'error');
				if (required) throw error;
			}
		}
		return transientBuffers;
	}

	async function prepareRequiredProjectSources(
		project: Project,
		options: SourceLifecycleLoadOptions,
	): Promise<PreparedRequiredProjectSources<Buffer, Provider>> {
		const requiredSourceIds = requiredAudioSourceIdSet(project, options);
		const prepared = new Map<string, PreparedProjectSourceEntry<Buffer, Provider>>();
		const ownership = createPreparedProjectSources({
			prepared,
			signal: options.signal,
			sourceBuffers,
			sourceChunkProviders,
			cacheSourceBuffer,
			throwIfAborted: throwIfSourceLoadAborted,
		});
		throwIfSourceLoadAborted(options.signal);
		let context: unknown = null;
		try {
			for (const source of project.sources.filter((candidate) => requiredSourceIds.has(candidate.id))) {
				if (isUnboundInterchangeAudioSource(source)) assertRequiredSourceMetadata(source, null);
				const productProvider = runtime.resolveProductAudioSource ? await resolveProductAudioChunkProvider(runtime, project, source, { signal: options.signal }) : null;
				if (productProvider) { prepared.set(source.id, Object.freeze({ kind: 'provider', value: productProvider })); continue; }
				const metadata = await raceAbortableRead(
					() => store.getSourceMetadata(source.storageKey || source.id),
					options.signal,
				);
				throwIfSourceLoadAborted(options.signal);
				assertRequiredSourceMetadata(source, metadata);
				if (isGeneratedMidiSource(metadata) || sourcePcmBytes(source) > SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES) {
					const provider = createStoredChunkProviderCandidate(source, metadata);
					if (!provider) {
						throw new Error(`Required rendered fallback source ${source.id} has no playable chunk provider.`);
					}
					prepared.set(source.id, Object.freeze({ kind: 'provider', value: provider }));
					continue;
				}
				context ??= await raceAbortableRead(
					() => engine.getAudioContext?.({ resume: false }),
					options.signal,
				);
				throwIfSourceLoadAborted(options.signal);
				const buffer = await raceAbortableRead(
					() => readStoredAudioBuffer(store, source, context),
					options.signal,
				);
				throwIfSourceLoadAborted(options.signal);
				if (buffer == null) throw new Error(`Required rendered fallback source ${source.id} is unavailable.`);
				assertRequiredSourceBuffer(source, buffer);
				prepared.set(source.id, Object.freeze({ kind: 'buffer', value: buffer, storageKey: source.storageKey || source.id }));
			}
		} catch (error) {
			try {
				await ownership.discard();
			} catch (cleanupError) {
				throw new AggregateError(
					[error, cleanupError],
					'Required source preparation and cleanup both failed.',
					{ cause: error },
				);
			}
			throw error;
		}
		return ownership;
	}

	async function activateStoredSource(source: SourceLifecycleSource, metadata: Metadata | null | undefined,
		options: ActivateStoredSourceOptions<Buffer, Peaks> = {}): Promise<Peaks> {
		const { activateStoredSourceWithProgress } = await import('./internal/stored-source-activation.ts');
		return activateStoredSourceWithProgress({
			SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES, audioBufferChannels, copy, engine,
			generateStoredWaveformPeaks, generateWaveformPeaks, peakCacheKey, readStoredAudioBuffer,
			sourceBuffers, sourcePcmBytes, sourcePeaks, store, registerStoredChunkProvider,
			cacheSourceBuffer: (id, buffer) => cacheSourceBuffer(id, buffer, source.storageKey),
		}, source, metadata, options);
	}

	async function ensureProjectSourcesAvailable(
		snapshot: Project,
		options: SourceLifecycleLoadOptions & Readonly<{ assertCurrent?: () => void }> = {},
		selectedAudioSourceIds?: ReadonlySet<string>,
	) {
		const requiredSourceIds = requiredAudioSourceIdSet(snapshot, options);
		const requiredVideoSourceIds = requiredVideoSourceIdSet(snapshot, options);
		const excludedAudioSourceIds = sourceIdSet(options.excludedAudioSourceIds ?? [], 'excluded audio source');
		const usedSourceIds = new Set(selectedAudioSourceIds ?? [
			...(snapshot?.clips || [])
			.filter((clip) => clip.kind !== 'video')
			.map((clip) => clip.sourceId),
			...(snapshot.takeGroups ?? []).flatMap((group) => group.takes.map((take) => take.sourceId)),
		]);
		for (const sourceId of excludedAudioSourceIds) usedSourceIds.delete(sourceId);
		for (const sourceId of requiredSourceIds) usedSourceIds.add(sourceId);
		const transientBuffers = new Map<string, Buffer>();
		const retainReadyAudio = (id: string): boolean => {
			const hasProvider = sourceChunkProviders.has(id);
			if (selectedAudioSourceIds || !hasProvider) {
				const buffer = sourceBuffers.get(id);
				if (buffer !== undefined) {
					// Later loads for the same operation can evict this buffer from the shared cache.
					transientBuffers.set(id, buffer);
					return true;
				}
			}
			return hasProvider;
		};
		const retainDecodedBuffer = (source: SourceLifecycleSource, buffer: Buffer): void => {
			const cached = cacheSourceBuffer(source.id, buffer, source.storageKey);
			if (!cached || selectedAudioSourceIds || !sourceChunkProviders.has(source.id)) transientBuffers.set(source.id, buffer);
		};
		const assertReady = () => { throwIfSourceLoadAborted(options.signal); options.assertCurrent?.(); };
		assertReady();
		for (const source of snapshot.sources) {
			if (selectedAudioSourceIds && !selectedAudioSourceIds.has(source.id)) continue;
			const storageKey = source.storageKey || source.id;
			const providerKey = storedChunkProviderStorageKey(sourceChunkProviders.get(source.id));
			const providerChanged = providerKey !== undefined && providerKey !== storageKey;
			const buffer = sourceBuffers.peek ? sourceBuffers.peek(source.id) : sourceBuffers.get(source.id);
			if (!providerChanged && !bufferHasDifferentStorage(buffer, storageKey)) continue;
			await Promise.all([invalidateSourceRuntime(source.id), providerChanged ? retireSourceChunkProvider(source.id) : undefined]);
			assertReady();
		}
		for (const source of (snapshot?.sources || []).filter((candidate) => (
			requiredVideoSourceIds.has(candidate.id)
		))) {
			await raceAbortableRead(() => activateVideoSource(source, { signal: options.signal }), options.signal);
			assertReady();
		}
		let context: unknown = null;
		for (const source of (snapshot?.sources || []).filter((candidate) => (
			candidate.kind !== 'video' && usedSourceIds.has(candidate.id)
		))) {
			const required = requiredSourceIds.has(source.id);
			if (keepSourceOffline(source, required)) continue;
			if (selectedAudioSourceIds && retainReadyAudio(source.id)) continue;
			if (runtime.resolveProductAudioSource && await activateProductAudioSource(snapshot, source, options.signal, assertReady)) continue;
			if (required) {
				const metadata = await raceAbortableRead(
					() => store.getSourceMetadata(source.storageKey || source.id),
					options.signal,
				);
				assertReady();
				assertRequiredSourceMetadata(source, metadata);
				const useChunkStream = isGeneratedMidiSource(metadata) || sourcePcmBytes(source) > SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES;
				if (useChunkStream) {
					if (!registerStoredChunkProvider(source, metadata)) {
						throw new Error(`Required rendered fallback source ${source.id} has no playable chunk provider.`);
					}
					sourceBuffers.delete(source.id);
					continue;
				}
				context ??= await raceAbortableRead(
					() => engine.getAudioContext?.({ resume: false }),
					options.signal,
				);
				assertReady();
				const buffer = await raceAbortableRead(
					() => readStoredAudioBuffer(store, source, context),
					options.signal,
				);
				assertReady();
				if (buffer == null) throw new Error(`Required rendered fallback source ${source.id} is unavailable.`);
				assertRequiredSourceBuffer(source, buffer);
				forgetChunkProvider(source.id);
				sourceBuffers.delete(source.id);
				retainDecodedBuffer(source, buffer);
				continue;
			}
			if (!sourceChunkProviders.has(source.id)) {
				const metadata = await raceAbortableRead(
					() => store.getSourceMetadata(source.storageKey || source.id),
					options.signal,
				);
				assertReady();
				if (!metadata) { retainReadyAudio(source.id); continue; }
				if (!sourceChunkProviders.has(source.id)) registerStoredChunkProvider(source, metadata);
			}
			if (retainReadyAudio(source.id)) continue;
			context ??= await raceAbortableRead(
				() => engine.getAudioContext?.({ resume: false }),
				options.signal,
			);
			assertReady();
			const buffer = await raceAbortableRead(
				() => readStoredAudioBuffer(store, source, context),
				options.signal,
			);
			assertReady();
			if (!buffer) continue;
			retainDecodedBuffer(source, buffer);
		}
		return transientBuffers;
	}

	async function prepareSelectedAudioSources(sourceIds: readonly string[], options: Readonly<{
		signal: AbortSignal;
		assertCurrent: () => void;
	}>): Promise<Readonly<PreparedProjectSourceInputs<Buffer, Provider>>> {
		const snapshot = runtime.getProject();
		if (!snapshot) throw new Error('Preparing audio sources requires an open project.');
		const selected = sourceIdSet(sourceIds, 'selected audio source');
		const transient = await ensureProjectSourcesAvailable(snapshot, options, selected);
		options.assertCurrent();
		const buffers = new Map<string, Buffer>();
		const providers = new Map<string, Provider>();
		for (const id of selected) {
			const buffer = transient.get(id) ?? sourceBuffers.get(id);
			const provider = sourceChunkProviders.get(id);
			if (buffer === undefined && provider === undefined) throw new RangeError(`Audio source ${id} is unavailable.`);
			if (buffer !== undefined) buffers.set(id, buffer);
			if (provider !== undefined) providers.set(id, provider);
		}
		return { sourceBuffers: buffers, chunkSources: providers };
	}

	return Object.freeze({
		activateStoredSource,
		cacheSourceBuffer,
		clearWaveformPcmWindows,
		ensureProjectSourcesAvailable,
		invalidateSourceRuntime,
		loadProjectSources,
		prepareRequiredProjectSources,
		prepareSelectedAudioSources,
		registerStoredChunkProvider,
		retireSourceChunkProvider,
		requestWaveformPcmWindow,
		restoreOfflineTimelineSources: createOfflineTimelineSourceRecovery(runtime, registerStoredChunkProvider),
	});
}
