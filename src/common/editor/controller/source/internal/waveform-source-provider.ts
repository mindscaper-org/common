/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortablePromise, raceAbortableRead } from '../../../../foundation/abort-race.ts';
import { disposeUnpublishedProductAudioChunkProvider, resolveProductAudioChunkProvider } from './product-audio-source-provider.ts';
import type { SourceLifecycleProject, SourceLifecycleServiceRuntime, SourceLifecycleSource, SourceLifecycleStore } from './source-lifecycle-types.d.ts';

interface ProviderAcquisition<Provider> {
	readonly controller: AbortController;
	readonly promise: Promise<Provider | null>;
	observers: number;
}

/** Share one cold provider acquisition across waveform ranges and clip identities. */
export function createWaveformSourceProviderLoader<Project extends SourceLifecycleProject, Provider, Metadata>(
	runtime: Pick<SourceLifecycleServiceRuntime<unknown, Project, Provider, unknown, Metadata>,
		'engine' | 'getProject' | 'resolveProductAudioSource' | 'sourceChunkProviders'> & {
		readonly store: Pick<SourceLifecycleStore<unknown, Metadata>, 'getSourceMetadata'>;
	},
	registerStoredChunkProvider: (source: SourceLifecycleSource, metadata: Metadata | null | undefined) => Provider | null,
) {
	const { engine, getProject, sourceChunkProviders, store } = runtime;
	const projectRequests = new WeakMap<Project, Map<string, ProviderAcquisition<Provider>>>();

	async function acquire(project: Project, source: SourceLifecycleSource, signal: AbortSignal): Promise<Provider | null> {
		if (getProject() !== project) return null;
		const product = await resolveProductAudioChunkProvider(runtime, project, source, { signal });
		if (product) {
			const installed = sourceChunkProviders.get(source.id);
			if (signal.aborted || installed !== undefined || getProject() !== project) {
				if (installed !== product) await disposeUnpublishedProductAudioChunkProvider(sourceChunkProviders, product);
				signal.throwIfAborted();
				return getProject() === project ? sourceChunkProviders.get(source.id) ?? null : null;
			}
			sourceChunkProviders.set(source.id, product);
			engine.setChunkSources?.(sourceChunkProviders);
			return product;
		}
		signal.throwIfAborted();
		if (getProject() !== project) return null;
		const installed = sourceChunkProviders.get(source.id);
		if (installed !== undefined) return installed;
		let metadata: Metadata | null | undefined;
		try {
			metadata = await raceAbortableRead(() => store.getSourceMetadata(source.storageKey || source.id), signal, 'immediate');
		} catch (error) {
			signal.throwIfAborted();
			const replacement = getProject() === project ? sourceChunkProviders.get(source.id) : undefined;
			if (replacement !== undefined) return replacement;
			throw error;
		}
		signal.throwIfAborted();
		if (getProject() !== project) return null;
		// Playback can register the source while the waveform is preparing it.
		const provider = sourceChunkProviders.get(source.id) ?? registerStoredChunkProvider(source, metadata);
		return provider && getProject() === project ? provider : null;
	}

	function startAcquisition(
		requests: Map<string, ProviderAcquisition<Provider>>,
		project: Project,
		source: SourceLifecycleSource,
	): ProviderAcquisition<Provider> {
		const controller = new AbortController();
		const acquisition: ProviderAcquisition<Provider> = {
			controller,
			observers: 0,
			promise: Promise.resolve().then(() => {
				controller.signal.throwIfAborted();
				return acquire(project, source, controller.signal);
			}).finally(() => {
				if (requests.get(source.id) === acquisition) requests.delete(source.id);
			}),
		};
		requests.set(source.id, acquisition);
		return acquisition;
	}

	return async function loadWaveformProvider(project: Project, source: SourceLifecycleSource, signal: AbortSignal) {
		signal.throwIfAborted();
		if (getProject() !== project) return null;
		const resident = sourceChunkProviders.get(source.id);
		if (resident !== undefined) return resident;
		const existingRequests = projectRequests.get(project);
		const requests = existingRequests ?? new Map<string, ProviderAcquisition<Provider>>();
		if (!existingRequests) projectRequests.set(project, requests);
		const acquisition = requests.get(source.id) ?? startAcquisition(requests, project, source);
		acquisition.observers += 1;
		let attached = true;
		function detach() {
			if (!attached) return;
			attached = false;
			acquisition.observers -= 1;
			if (acquisition.observers === 0 && requests.get(source.id) === acquisition) {
				requests.delete(source.id);
				acquisition.controller.abort(signal.reason);
			}
		}
		signal.addEventListener('abort', detach, { once: true });
		try {
			return await raceAbortablePromise(acquisition.promise, signal);
		} finally {
			signal.removeEventListener('abort', detach);
			detach();
		}
	};
}
