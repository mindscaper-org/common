/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { createLinkedPcmImporter } from '../../src/common/editor/controller/import/internal/linked-media/linked-wav-import-service.ts';

export const LOCATOR_ID = 'locator_0000000000000001';
export const LOCATOR_REVISION = 'revision_0000000000000001';

type FixtureCall = readonly [string, unknown?, unknown?];

class TestSourceChunkProviders extends Map<string, unknown> {
	readonly #calls: FixtureCall[];
	readonly #drainOperation: () => Promise<void>;

	constructor(calls: FixtureCall[], drainOperation: () => Promise<void>) {
		super();
		this.#calls = calls;
		this.#drainOperation = drainOperation;
	}

	override delete(sourceId: string): boolean {
		this.#calls.push(['delete-provider', sourceId]);
		return super.delete(sourceId);
	}

	async drain(): Promise<void> {
		this.#calls.push(['drain-providers:start']);
		await this.#drainOperation();
		this.#calls.push(['drain-providers:done']);
	}
}

interface FixtureOptions {
	readonly activation?: (signal: AbortSignal | undefined) => Promise<void>;
	readonly activationError?: Error;
	readonly binding?: () => Promise<void>;
	readonly bindingError?: Error;
	readonly metadata?: () => Promise<void>;
	readonly providerDrainOperation?: () => Promise<void>;
}

export function importFixture(options: FixtureOptions = {}) {
	const calls: FixtureCall[] = [];
	const sourceBuffers = new Map<string, unknown>();
	const sourceChunkProviders = new TestSourceChunkProviders(
		calls,
		options.providerDrainOperation ?? (async () => undefined),
	);
	const sourcePeaks = new Map<string, unknown>();
	let project = Object.freeze({ id: 'project-1', tracks: Object.freeze([]), sources: Object.freeze([]) });
	let projectCurrent = true;
	let nextId = 0;
	const file = Object.freeze({ name: 'field-recording.wav', type: 'audio/wav', size: 60 });
	const descriptor = Object.freeze({
		frameCount: 4,
		channelCount: 2,
		sampleRate: 48_000,
		markers: Object.freeze([]),
	});
	const importOptions = Object.freeze({
		destination: 'project-bin',
		trackId: null,
		timelineStartFrame: 0,
		linkedAudioLocatorId: LOCATOR_ID,
		linkedAudioLocatorRevision: LOCATOR_REVISION,
	});
	const wavMetadata = Object.freeze({
		importOptions,
		warnings: Object.freeze([]),
		projectBext: null,
		projectIxml: null,
		projectCart: null,
		projectAdmCandidate: null,
		sourceBext: null,
		sourceIxml: null,
		sourceCart: null,
		sourceAdm: null,
	});
	const importLinkedPcm = createLinkedPcmImporter({
		SOURCE_CHUNK_FRAMES: 65_536,
		activateStoredSource: async (_source, _metadata, activationOptions?: Readonly<{ signal?: AbortSignal }>) => {
			calls.push(['activate-source']);
			sourceBuffers.set('source-1', {});
			sourceChunkProviders.set('source-1', {});
			sourcePeaks.set('source-1', {});
			if (options.activationError) throw options.activationError;
			await options.activation?.(activationOptions?.signal);
		},
		assertProject: () => {
			calls.push(['assert-project']);
			if (!projectCurrent) throw new Error('Test project is no longer active');
		},
		captureProject: () => { calls.push(['capture-project']); return 'project-generation-1'; },
		commit: (command) => {
			calls.push(['commit-command', command]);
			project = Object.freeze({ ...project, sources: Object.freeze([{ id: 'source-1' }]) }) as never;
		},
		copy: Object.freeze({ track: 'Track' }),
		createStableId: (prefix) => `${prefix}-${++nextId}`,
		getProject: () => project,
		importResultWithWarnings: (result) => result,
		peakCacheKey: (sourceId) => `peaks:${sourceId}`,
		prepareImportedMediaCommand: (source) => {
			calls.push(['prepare-command', source]);
			return {
				command: Object.freeze({ type: 'source/add', source }),
				selection: Object.freeze({}),
				result: Object.freeze({ destination: 'project-bin', sourceId: source.id }),
			};
		},
		projectSampleRate: () => 48_000,
		retireSourceChunkProvider: async (sourceId) => {
			sourceChunkProviders.delete(sourceId);
			calls.push(['publish-engine-providers']);
			await sourceChunkProviders.drain();
		},
		sourceBuffers,
		sourcePeaks,
		store: {
			async bindLinkedAudioOriginal(projectId, source, locatorId, bindOptions) {
				calls.push(['bind-audio', source, { locatorId, ...bindOptions }]);
				assert.equal(projectId, 'project-1');
				if (options.bindingError) throw options.bindingError;
				await options.binding?.();
				return Object.freeze({ bindingToken: 'binding_token_00000001' });
			},
			async deleteAnalysis(key) { calls.push(['delete-analysis', key]); },
			async getSourceMetadata(storageKey) {
				calls.push(['get-source-metadata', storageKey]);
				await options.metadata?.();
				return Object.freeze({ sourceId: storageKey, chunkCount: 1 });
			},
			async releaseLinkedOriginalLocator(reference) {
				calls.push(['release-locator', reference]);
				return true;
			},
			async unlinkLinkedAudioOriginal(projectId, sourceId, bindingToken) {
				calls.push(['unlink-audio', { projectId, sourceId, bindingToken }]);
				return true;
			},
		},
		stripExtension: (name) => name.replace(/\.[^.]+$/u, ''),
		warnEnvelope: () => { calls.push(['warn-envelope']); },
	});
	return {
		calls,
		descriptor,
		file,
		importLinkedPcm,
		importLinkedWav: importLinkedPcm,
		invalidateProject: () => { projectCurrent = false; },
		options: importOptions,
		sourceBuffers,
		sourceChunkProviders,
		sourcePeaks,
		wavMetadata,
	};
}
