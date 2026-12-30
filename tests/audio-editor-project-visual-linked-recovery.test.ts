/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createProjectVisualService, type ProjectVisualProject, type ProjectVisualServiceDependencies, type ProjectVisualStore } from '../src/common/editor/controller/document/project-visual-service.ts';
import { createOfflineTimelineSourceRecovery } from '../src/common/editor/controller/source/internal/offline-timeline-sources.ts';
import { EditorProjectGeneration } from '../src/common/editor/controller/shared/lifecycle.ts';
import { createProjectStore } from '../src/common/editor/storage.js';
import type { LinkedVideoOriginalPort } from '../src/common/editor/storage/linked-video-original-resolver.ts';
import { deferred, remainsPending, deferred as createTestDeferred } from './helpers/async-test-control.ts';
import { isObjectValue } from '../src/common/foundation/object-value.ts';

const source = {
	kind: 'video', id: 'recovered-video', storageKey: 'saved-video-storage', mimeType: 'video/mp4',
	frameCount: 48_000, sampleRate: 48_000, width: 320, height: 180, frameRate: 30,
	videoCodec: 'h264', audioCodec: null, hasAudio: false,
} as const;
const project = { id: 'recovered-project', schemaVersion: 1, sources: [source], clips: [], tracks: [] };

test('a torn managed video body falls through to the current linked original', async (context) => {
	const video = new Blob(['verified linked video'], { type: 'video/mp4' });
	const locatorId = 'retained_video_locator_0001';
	const locatorRevision = 'retained_video_revision_0001';
	let linkedReads = 0;
	const linkedVideoOriginalPort: LinkedVideoOriginalPort = {
		load(id, { expectedRevision }) {
			assert.equal(id, locatorId);
			assert.equal(expectedRevision, locatorRevision);
			linkedReads += 1;
			return { blob: video, locatorRevision };
		},
	};
	const store = createProjectStore({
		indexedDB: null,
		preferOpfs: false,
		ephemeralMemory: true,
		linkedVideoOriginalPort,
	});
	const { service, blobs } = visualFixture({
		loadMediaAsset: (key, options) => store.loadMediaAsset(key, options),
		resolveLinkedVideoOriginal: (projectId, current, options) => {
			assert.equal(projectId, project.id);
			assert.equal(current, source);
			return store.resolveLinkedVideoOriginal(projectId, source, options);
		},
		listVideoDerivatives: async () => [],
		loadVideoDerivative: async () => null,
	});
	context.after(async () => { await service.dispose(); await store.close(); });

	await store.writeMediaAsset(source.storageKey, video, { mimeType: source.mimeType });
	await store.bindLinkedVideoOriginal(project.id, source, locatorId, { expectedSnapshot: video, expectedLocatorRevision: locatorRevision });
	const bindingReads = linkedReads;
	assert.equal((await service.activateVideoSource(source))?.mediaUrl, 'blob:visual-1');
	assert.equal(linkedReads, bindingReads, 'a working managed body is used before the linked original');
	const managed = store.memory.mediaAssets.get(source.storageKey);
	assert.ok(isObjectValue(managed));
	store.memory.mediaAssets.set(source.storageKey, { ...managed, blob: null });
	await assert.rejects(store.loadMediaAsset(source.storageKey), /local media asset is missing/u);

	const preview = await service.activateVideoSource(source);
	assert.equal(preview?.mediaUrl, 'blob:visual-2');
	assert.equal(linkedReads, bindingReads + 1);
	assert.equal(await blobs.get('blob:visual-2')?.text(), 'verified linked video');
	assert.equal(blobs.has('blob:visual-1'), false);
	assert.equal(service.getVideoSourceVisualData(source.id, { sourceMonitor: true })?.sourceMonitorBlob, blobs.get('blob:visual-2'));
});

test('a denied or cancelled managed read does not resolve a linked original', async (context) => {
	const blocked = new DOMException('Managed video permission was denied.', 'NotAllowedError');
	const controller = new AbortController();
	const cancelled = new Error('Cancel this preview');
	let cancellation = false;
	let linkedReads = 0;
	const { service, blobs } = visualFixture({
		async loadMediaAsset() {
			if (!cancellation) throw blocked;
			controller.abort(cancelled);
			throw new DOMException('The local media record is missing.', 'NotFoundError');
		},
		async resolveLinkedVideoOriginal() { linkedReads += 1; return null; },
		listVideoDerivatives: async () => [],
		loadVideoDerivative: async () => null,
	});
	context.after(() => service.dispose());

	await assert.rejects(service.activateVideoSource(source), (error: unknown) => error === blocked);
	cancellation = true;
	await assert.rejects(service.activateVideoSource(source, { signal: controller.signal }), (error: unknown) => error === cancelled);
	assert.equal(linkedReads, 0);
	assert.equal(blobs.size, 0);
});

test('one slow linked playback release does not keep other sources open', async () => {
	const second = { ...source, id: 'other-video', storageKey: 'other-video' };
	const { promise: firstRelease, resolve: finishFirst } = createTestDeferred<void>();
	const released: string[] = [];
	const { service } = visualFixture({
		loadMediaAsset: async () => null,
		leaseLinkedVideoOriginalPlayback: async (_projectId, current) => ({
			binding: { bindingToken: current.id },
			mediaUrl: `soundscaper-app://bundle/_desktop/read/linked-video-range-v1/${current.id}/video.mp4`,
			async release() {
				released.push(current.id);
				if (current.id === source.id) await firstRelease;
			},
		}),
		listVideoDerivatives: async () => [],
		loadVideoDerivative: async () => null,
	}, { ...project, sources: [source, second] });
	await service.activateVideoSource(source);
	await service.activateVideoSource(second);
	const closing = service.dispose();
	try {
		await Promise.resolve();
		assert.deepEqual([...released], [source.id, second.id]);
	} finally {
		finishFirst();
		await closing;
	}
});

test('linked recovery keeps a proxy playable without declaring its missing original restored', async (context) => {
	const missingSourceIds = new Set([source.id]);
	const offlineLinkedSourceIds = new Set([source.id]);
	const currentProject = { ...project, clips: [{ id: 'clip', sourceId: source.id, kind: 'video' }] };
	let originalPresent = false;
	let originalReads = 0;
	let originalReleases = 0;
	const { service } = visualFixture({
		loadMediaAsset: async () => null,
		async leaseLinkedVideoOriginalPlayback() {
			originalReads += 1;
			return originalPresent ? {
				binding: { bindingToken: 'recovered' },
				mediaUrl: 'blob:verified-original',
				release() { originalReleases += 1; },
			} : null;
		},
		listVideoDerivatives: async () => [],
		loadVideoDerivative: async () => null,
	}, currentProject, {
		missingSourceIds, offlineLinkedSourceIds,
		resolveProductVideoPreviewMedia: async () => ({ mediaKind: 'proxy', body: new Blob(['verified proxy']) }),
	});
	context.after(() => service.dispose());
	const recover = createOfflineTimelineSourceRecovery({
		activateVideoSource: service.activateVideoSource, offlineLinkedSourceIds,
		state: { missingSourceIds }, sourceBuffers: new Map(),
		store: { getSourceMetadata: async () => null },
	}, () => undefined);
	const signal = new AbortController().signal;

	assert.equal(await recover(currentProject, signal, () => undefined), true);
	assert.equal(service.getVideoSourceVisualData(source.id)?.mediaKind, 'proxy');
	assert.equal(missingSourceIds.has(source.id), true);
	assert.equal(offlineLinkedSourceIds.has(source.id), true);
	assert.equal(service.hasMissingTimelineSources(currentProject), true);
	assert.equal(service.hasMissingTimelineSources(currentProject, { allowVerifiedVideoProxy: true }), false);
	const replacementProject = { ...currentProject, sources: [{ ...source, storageKey: 'replacement' }] };
	assert.equal(service.hasMissingTimelineSources(replacementProject, { allowVerifiedVideoProxy: true }), true);
	assert.equal(originalReads, 1);

	originalPresent = true;
	assert.equal(await recover(currentProject, signal, () => undefined), true);
	assert.equal(service.getVideoSourceVisualData(source.id)?.mediaKind, 'proxy');
	assert.equal(missingSourceIds.has(source.id), false);
	assert.equal(offlineLinkedSourceIds.has(source.id), false);
	assert.equal(service.hasMissingTimelineSources(currentProject), false);
	assert.equal(originalReads, 2);
	assert.equal(originalReleases, 1);
});

for (const carrier of ['managed body', 'linked body', 'ranged lease'] as const) {
	test(`an invalid ${carrier} does not prove original availability for a proxy`, async (context) => {
		let released = 0;
		let seenOriginal: boolean | undefined;
		const { service } = visualFixture({
			async loadMediaAsset() { return carrier === 'managed body' ? { record: 'metadata only' } : null; },
			async resolveLinkedVideoOriginal() { return carrier === 'linked body' ? { blob: 'not a video body', binding: {} } : null; },
			async leaseLinkedVideoOriginalPlayback() {
				return carrier === 'ranged lease' ? { binding: {}, mediaUrl: '', release() { released += 1; } } : null;
			},
			listVideoDerivatives: async () => [],
			loadVideoDerivative: async () => null,
		}, project, {
			async resolveProductVideoPreviewMedia(request) {
				seenOriginal = await request.hasOriginal();
				return { mediaKind: 'proxy', body: new Blob(['verified proxy']) };
			},
		});
		context.after(() => service.dispose());
		const visual = await service.activateVideoSource(source, { verifyOriginal: true });
		assert.equal(seenOriginal, false);
		assert.equal(visual?.mediaKind, 'proxy');
		assert.equal(visual.originalAvailable, false);
		assert.equal(released, carrier === 'ranged lease' ? 1 : 0);
	});
}

for (const reset of ['source', 'project'] as const) {
	test(`disposal waits for an in-flight ${reset} video retirement`, async () => {
		const second = { ...source, id: 'other-video', storageKey: 'other-video' };
		const firstRelease = deferred<void>();
		const released: string[] = [];
		const { service } = visualFixture({
			loadMediaAsset: async () => null,
			leaseLinkedVideoOriginalPlayback: async (_projectId, current) => ({
				binding: { bindingToken: current.id },
				mediaUrl: `blob:${current.id}`,
				async release() {
					released.push(current.id);
					if (current.id === source.id) await firstRelease.promise;
				},
			}),
			listVideoDerivatives: async () => [],
			loadVideoDerivative: async () => null,
		}, { ...project, sources: [source, second] });
		await service.activateVideoSource(source);
		await service.activateVideoSource(second);
		const retiring = reset === 'source' ? service.revokeVideoVisual(source.id) : service.revokeVideoVisuals();
		const disposal = service.dispose();
		try {
			assert.equal(await remainsPending(disposal), true);
			assert.deepEqual(released, [source.id, second.id]);
		} finally {
			firstRelease.resolve();
			await retiring;
			await disposal;
		}
		assert.deepEqual(released, [source.id, second.id]);
	});
}

function visualFixture(
	store: ProjectVisualStore,
	currentProject: ProjectVisualProject = project,
	options: Partial<Pick<ProjectVisualServiceDependencies, 'missingSourceIds' | 'offlineLinkedSourceIds' | 'resolveProductVideoPreviewMedia'>> = {},
) {
	const generation = new EditorProjectGeneration();
	generation.activate(project.id);
	const blobs = new Map<string, Blob>();
	let sequence = 0;
	const service = createProjectVisualService({
		getProject: () => currentProject,
		captureProject: (id) => generation.capture(id),
		assertProject: (token) => generation.assertCurrent(token as ReturnType<EditorProjectGeneration['capture']>),
		missingSourceIds: new Set(),
		...options,
		sourceBuffers: new Map(),
		sourcePeaks: new Map(),
		waveformPcmWindows: new Map(),
		store,
		projectDurationFrames: () => source.frameCount,
		url: {
			createObjectURL(blob) {
				const url = `blob:visual-${++sequence}`;
				blobs.set(url, blob);
				return url;
			},
			revokeObjectURL(url) { blobs.delete(url); },
		},
	});
	return { service, blobs };
}
