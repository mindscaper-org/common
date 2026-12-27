/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	createSourceLifecycleService,
	type SourceLifecycleClip,
	type SourceLifecycleProject,
	type SourceLifecycleServiceRuntime,
	type SourceLifecycleWaveformPcmRequest,
} from '../../src/common/editor/controller/source/source-lifecycle-service.ts';
import { createWaveformPcmWindowCache } from '../../src/common/editor/controller/source/internal/waveform-pcm-window-cache.ts';
import { createSourceBufferCache } from '../../src/common/editor/source-buffer-cache.js';
import { deferred } from './async-test-control.ts';

export function createSourceLifecycleFixture(options: Readonly<{
	reuseContainedWaveformRequests?: boolean;
	ignoreWaveformAbort?: boolean;
	additionalAudioClips?: number;
	videoFailure?: Error;
	videoResult?: null;
	maximumWaveformFrames?: number;
	clipSourceWindowRange?: (
		clip: SourceLifecycleClip,
		startFrame: number,
		endFrame: number,
		sourceFrameCount: number,
		paddingFrames?: number,
	) => Readonly<{ startFrame: number; endFrame: number }>;
}> = {}) {
	const source = { id: 'source', kind: 'audio', frameCount: 100, storageKey: 'source' };
	const clip = { id: 'clip', sourceId: source.id, durationFrames: 100 };
	const clips = [clip, ...Array.from({ length: options.additionalAudioClips ?? 0 }, (_, index) => ({
		...clip, id: `clip-${index + 1}`,
	}))];
	let project = { id: 'project-a', clips, sources: [source] };
	let resolveRead: (channels: Float32Array[]) => void = () => undefined;
	let waveformPcmReads = 0;
	const waveformPcmReadSignals: Array<AbortSignal | undefined> = [];
	let publishes = 0;
	const clipWaveformPcmRequests = new Map<string, SourceLifecycleWaveformPcmRequest>();
	const clipWaveformPcmWindows = createWaveformPcmWindowCache(2, options.maximumWaveformFrames ?? 100);
	const sourceChunkProviders = new Map<string, unknown>([['source', { id: 'provider' }]]);
	const sourcePeaks = new Map<string, unknown>();
	const cachedBuffers = new Map<string, unknown>();
	const deletedAnalyses: string[] = [];
	const activatedVideoSources: Array<Readonly<{ id: string }>> = [];
	const activatedVideoSignals: Array<AbortSignal | undefined> = [];
	const missingSourceIds = new Set<string>();
	const sourceBuffers = {
		[Symbol.iterator]: () => cachedBuffers[Symbol.iterator](),
		has: (id: string) => cachedBuffers.has(id),
		get: (id: string) => cachedBuffers.get(id),
		delete: (id: string) => cachedBuffers.delete(id),
		setIfFits(id: string, value: unknown) {
			cachedBuffers.set(id, value);
			return true;
		},
	};
	const runtime: SourceLifecycleServiceRuntime = {
		MAXIMUM_WAVEFORM_PCM_WINDOW_ENTRIES: 2,
		MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES: options.maximumWaveformFrames ?? 100,
		SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES: 1_024,
		activateVideoSource: async (candidate, activationOptions) => {
			if (options.videoFailure) throw options.videoFailure;
			activatedVideoSources.push(candidate);
			activatedVideoSignals.push(activationOptions?.signal);
			return options.videoResult;
		},
		allProjectClips: (value) => value.clips,
		audioBufferChannels: (value) => (
			(value as Readonly<{ channels?: readonly Float32Array[] }>).channels ?? []
		),
		clipSourceWindowRange: options.clipSourceWindowRange
			?? ((_value, startFrame, endFrame) => ({ startFrame, endFrame })),
		clipWaveformPcmRequests,
		clipWaveformPcmWindows,
		copy: {},
		createStoredChunkProviderCandidate: () => ({ id: 'created-provider' }),
		engine: { getAudioContext: async () => null },
		findClip: (value, id) => value.clips.find((candidate) => candidate.id === id),
		findSource: (value, id) => value.sources.find((candidate) => candidate.id === id),
		generateStoredWaveformPeaks: async () => ({ levels: [] }),
		generateWaveformPeaks: async () => ({ levels: [] }),
		getProject: () => project,
		legacyPeakCacheKey: (id) => `legacy:${id}`,
		peakCacheKey: (id) => `peak:${id}`,
		publishDocumentSnapshot: () => { publishes += 1; },
		readStoredAudioBuffer: async () => null,
		readWaveformPcmWindow: (_provider, _range, readOptions) => {
			waveformPcmReads += 1;
			waveformPcmReadSignals.push(readOptions?.signal);
			return new Promise<Float32Array[]>((resolve, reject) => {
				resolveRead = resolve;
				if (!options.ignoreWaveformAbort) readOptions?.signal?.addEventListener('abort', () => reject(
					readOptions.signal?.reason,
				), { once: true });
			});
		},
		setStatus: () => undefined,
		sourceAudioBufferBytes: (value) => Number((value as Readonly<{ byteLength?: unknown }>).byteLength),
		sourceBuffers,
		sourceChunkProviders,
		sourcePcmBytes: () => 0,
		sourcePeaks,
		state: { missingSourceIds },
		store: {
			getSourceMetadata: async () => null,
			loadAnalysis: async () => null,
			saveAnalysis: async () => undefined,
			deleteAnalysis: async (key: string) => { deletedAnalyses.push(key); },
		},
		waveformPcmWindowContains: (window, range) => Boolean(
			options.reuseContainedWaveformRequests
				&& window
				&& window.startFrame <= range.startFrame
				&& window.endFrame >= range.endFrame,
		),
		waveformPeaksHaveRms: () => true,
	};
	return {
		service: createSourceLifecycleService(runtime),
		source,
		clip,
		clips,
		cachedBuffers,
		deletedAnalyses,
		sourceChunkProviders,
		sourcePeaks,
		activatedVideoSources,
		activatedVideoSignals,
		missingSourceIds,
		clipWaveformPcmRequests,
		clipWaveformPcmWindows,
		publishes: () => publishes,
		waveformPcmReads: () => waveformPcmReads,
		waveformPcmReadSignals,
		replaceProject() {
			project = { ...project, id: 'project-b' };
		},
		resolveRead(channels: Float32Array[]) {
			resolveRead(channels);
		},
	};
}

interface RequiredSourceFixtureOptions {
	readonly generatedMidi?: boolean;
	readonly long?: boolean;
	readonly streamable?: boolean;
	readonly buffer?: Readonly<Record<string, unknown>> | null;
	readonly cacheFits?: boolean;
	readonly cacheByteLimit?: number;
	readonly cacheCapacityBytes?: number;
	readonly metadata?: Readonly<Record<string, unknown>> | null;
	readonly metadataFailure?: Readonly<{ storageKey: string; error: Error }>;
	readonly providerDisposalFailure?: Error;
	readonly resolveProductAudioSource?: SourceLifecycleServiceRuntime['resolveProductAudioSource'];
	readonly stall?: 'metadata' | 'context' | 'buffer';
}

export function createRequiredSourceFixture(options: RequiredSourceFixtureOptions = {}) {
	const source = Object.freeze({
		id: 'fallback-source', kind: 'audio', storageKey: 'fallback-storage',
		frameCount: 4, channelCount: 2, sampleRate: 48_000, chunkFrames: 4,
	});
	const project = Object.freeze({
		id: 'fallback-project',
		clips: Object.freeze([]),
		projectBin: Object.freeze({ clips: Object.freeze([]) }),
		sources: Object.freeze([source]),
	});
	let currentProject: SourceLifecycleProject = project;
	const defaultBuffer = Object.freeze({
		length: 4,
		numberOfChannels: 2,
		sampleRate: 48_000,
		getChannelData: () => new Float32Array(4),
	});
	const loadedBuffer = options.buffer === undefined ? defaultBuffer : options.buffer;
	const metadata = options.metadata === undefined ? Object.freeze({
		...(options.generatedMidi ? { storage: 'midi-generated-v1' } : {}),
		id: source.id,
		frameCount: source.frameCount,
		channelCount: source.channelCount,
		sampleRate: source.sampleRate,
		chunkFrames: source.chunkFrames,
		chunkCount: 1,
	}) : options.metadata;
	const metadataStall = deferred<typeof metadata>();
	const audioContext = Object.freeze({ createBuffer() {} });
	const contextStall = deferred<typeof audioContext>();
	const bufferStall = deferred<typeof loadedBuffer>();
	const stallStarted = deferred<void>();
	const boundedCache = options.cacheCapacityBytes === undefined ? null : createSourceBufferCache({ maxBytes: options.cacheCapacityBytes });
	const cachedBuffers: Map<string, Readonly<Record<string, unknown>>> = boundedCache ?? new Map([
		['fallback-source', Object.freeze({ stale: true })],
	]);
	const sourceBuffers = boundedCache ?? {
		[Symbol.iterator]: () => cachedBuffers[Symbol.iterator](),
		has: (id: string) => cachedBuffers.has(id),
		get: (id: string) => cachedBuffers.get(id),
		delete: (id: string) => cachedBuffers.delete(id),
		setIfFits(id: string, value: Readonly<Record<string, unknown>>) {
			if (options.cacheFits === false) return false;
			cachedBuffers.set(id, value);
			return true;
		},
	};
	const sourceChunkProviders = new Map<string, unknown>([[source.id, Object.freeze({ stale: true })]]);
	const publishedProviders: Array<ReadonlyMap<string, unknown>> = [];
	let providerDisposals = 0;
	const freshProvider = Object.freeze({
		marker: 'fresh-provider',
		async dispose() {
			providerDisposals += 1;
			if (options.providerDisposalFailure) throw options.providerDisposalFailure;
		},
	});
	const statuses: string[] = [];
	const missingSourceIds = new Set<string>();
	let bufferReads = 0;
	const runtime: SourceLifecycleServiceRuntime<Readonly<Record<string, unknown>>> = {
		MAXIMUM_WAVEFORM_PCM_WINDOW_ENTRIES: 2,
		MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES: 100,
		SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES: options.cacheByteLimit ?? 16,
		activateVideoSource: async () => undefined,
		allProjectClips: (value) => [...value.clips, ...(value.projectBin?.clips ?? [])],
		audioBufferChannels: () => [],
		clipSourceWindowRange: (_value, startFrame, endFrame) => ({ startFrame, endFrame }),
		clipWaveformPcmRequests: new Map(),
		copy: {},
		createStoredChunkProviderCandidate: () => (
			options.streamable ?? options.long === true ? freshProvider : null
		),
		resolveProductAudioSource: options.resolveProductAudioSource,
		engine: {
			getAudioContext: async () => {
				if (options.stall === 'context') {
					stallStarted.resolve();
					return contextStall.promise;
				}
				return audioContext;
			},
			setChunkSources(providers: ReadonlyMap<string, unknown>) {
				publishedProviders.push(new Map(providers));
			},
		},
		findClip: () => null,
		findSource: () => source,
		generateStoredWaveformPeaks: async () => ({ levels: [] }),
		generateWaveformPeaks: async () => ({ levels: [] }),
		getProject: () => currentProject,
		legacyPeakCacheKey: (id) => `legacy:${id}`,
		peakCacheKey: (id) => `peak:${id}`,
		publishDocumentSnapshot: () => undefined,
		readStoredAudioBuffer: async () => {
			bufferReads += 1;
			if (options.stall === 'buffer') {
				stallStarted.resolve();
				return bufferStall.promise;
			}
			return loadedBuffer;
		},
		readWaveformPcmWindow: async () => [],
		setStatus: (message) => { statuses.push(String(message)); },
		sourceAudioBufferBytes: (value) => Number(value.length) * Number(value.numberOfChannels) * 4,
		sourceBuffers,
		sourceChunkProviders,
		sourcePcmBytes: () => options.long ? 32 : 8,
		sourcePeaks: new Map(),
		state: { missingSourceIds },
		store: {
			getSourceMetadata: async (storageKey: string) => {
				if (options.metadataFailure?.storageKey === storageKey) {
					throw options.metadataFailure.error;
				}
				if (options.stall === 'metadata') {
					stallStarted.resolve();
					return metadataStall.promise;
				}
				return metadata;
			},
			readSourceChunk: async () => ({ channels: [] }),
			loadAnalysis: async () => null,
			saveAnalysis: async () => undefined,
			deleteAnalysis: async () => undefined,
		},
		waveformPcmWindowContains: () => false,
		waveformPeaksHaveRms: () => true,
	};
	return {
		bufferReads: () => bufferReads,
		cachedBuffers,
		missingSourceIds,
		project,
		providerDisposals: () => providerDisposals,
		publishedProviders,
		resolveStall() {
			if (options.stall === 'metadata') metadataStall.resolve(metadata);
			if (options.stall === 'context') contextStall.resolve(audioContext);
			if (options.stall === 'buffer') bufferStall.resolve(loadedBuffer);
		},
		service: createSourceLifecycleService(runtime),
		setProject(snapshot: SourceLifecycleProject) { currentProject = snapshot; },
		source,
		sourceChunkProviders,
		freshProvider,
		stallStarted: stallStarted.promise,
		statuses,
	};
}
