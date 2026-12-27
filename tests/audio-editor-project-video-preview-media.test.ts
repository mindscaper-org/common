/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createProjectVisualService, type ProjectVisualProject } from '../src/common/editor/controller/document/project-visual-service.ts';
import { createVideoTimingAssetPublication } from '../src/common/editor/video-timing-asset.ts';
import { deferred } from './helpers/async-test-control.ts';

test('an authenticated product proxy makes an offline video visual available without reading it as an original', async () => {
	const source = Object.freeze({ id: 'video', kind: 'video', storageKey: 'original' });
	const project = Object.freeze({
		id: 'project', schemaVersion: 20,
		sources: Object.freeze([source]),
		clips: Object.freeze([{
			id: 'clip', kind: 'video', sourceId: 'video', timelineStartFrame: 0, durationFrames: 10,
		}]),
		tracks: Object.freeze([{ id: 'track', clipIds: Object.freeze(['clip']) }]),
	});
	let originalReads = 0;
	let proxyRequests = 0;
	const service = createProjectVisualService({
		getProject: () => project,
		captureProject: () => project,
		assertProject: (token) => { assert.equal(token, project); },
		missingSourceIds: new Set(['video']),
		sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
		store: {
			loadMediaAsset: async () => { originalReads += 1; return null; },
			listVideoDerivatives: async () => [],
			loadVideoDerivative: async () => null,
		},
		resolveProductVideoPreviewMedia: async (request) => {
			proxyRequests += 1;
			assert.equal(request.project, project);
			assert.equal(request.source, source);
			request.assertCurrent();
			return Object.freeze({ body: new Blob(['proxy'], { type: 'video/mp4' }), mediaKind: 'proxy' });
		},
		projectDurationFrames: () => 10,
		url: { createObjectURL: () => 'blob:proxy', revokeObjectURL() {} },
	});

	const visual = await service.activateVideoSource(source);
	assert.equal(proxyRequests, 1);
	assert.equal(originalReads, 0);
	assert.deepEqual(visual, {
		mediaUrl: 'blob:proxy', posterUrl: null, thumbnails: [], mediaKind: 'proxy',
	});
	assert.equal(service.getClipVisualData('clip')?.available, true);
	assert.equal(service.getClipVisualData('clip')?.mediaKind, 'proxy');
	assert.deepEqual(service.getVideoSourceVisualData('video'), {
		source, available: true, mediaUrl: 'blob:proxy', posterUrl: null, thumbnails: [], mediaKind: 'proxy',
	});
});

test('a strict product preview refusal never falls through to the original loader', async () => {
	const source = Object.freeze({ id: 'video', kind: 'video', storageKey: 'original' });
	const project = Object.freeze({
		id: 'project', schemaVersion: 27, sources: Object.freeze([source]),
		clips: Object.freeze([{ id: 'clip', kind: 'video', sourceId: 'video' }]),
		tracks: Object.freeze([{ id: 'track', clipIds: Object.freeze(['clip']) }]),
	});
	let originalReads = 0;
	const refusal = Object.assign(new Error('Proxy mode is unavailable.'), {
		code: 'FRAMESCAPER_PROXY_PREVIEW_UNAVAILABLE',
	});
	const service = createProjectVisualService({
		getProject: () => project,
		captureProject: () => project,
		assertProject: () => undefined,
		missingSourceIds: new Set(), sourceBuffers: new Map(), sourcePeaks: new Map(),
		waveformPcmWindows: new Map(),
		store: {
			loadMediaAsset: async () => { originalReads += 1; return new Blob(['original']); },
			listVideoDerivatives: async () => [], loadVideoDerivative: async () => null,
		},
		resolveProductVideoPreviewMedia: async () => { throw refusal; },
		projectDurationFrames: () => 10,
		url: { createObjectURL: () => 'blob:original', revokeObjectURL() {} },
	});
	await assert.rejects(service.activateVideoSource(source), (error: unknown) => error === refusal);
	assert.equal(originalReads, 0);
});

for (const stage of ['proxy', 'composition', 'timing'] as const) {
	test(`a retired ${stage} preparation cannot report a failure over the replacement preview`, async () => {
		const digest = '2'.repeat(64);
		const timing = createVideoTimingAssetPublication(digest, {
			timescale: 1_000, presentationTicks: [0n, 40n], finalFrameDurationTicks: 40n,
		});
		const source = { id: 'video', kind: 'video', storageKey: 'original', contentSha256: digest,
			timingAsset: stage === 'timing' ? timing.reference : null };
		let project: ProjectVisualProject = { id: 'project', schemaVersion: 1, sources: [source], clips: [], tracks: [] };
		const retired = deferred<never>(), entered = deferred<void>();
		let released = 0;
		const service = createProjectVisualService({
			getProject: () => project, captureProject: () => project.id, assertProject: token => { assert.equal(token, project.id); },
			missingSourceIds: new Set(), sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
			store: {
				async loadMediaAsset(key) {
					if (key === timing.reference.storageKey) {
						entered.resolve();
						return retired.promise;
					}
					return key === 'original' ? null : new Blob(['replacement']);
				},
				async leaseLinkedVideoOriginalPlayback() {
					return { binding: {}, mediaUrl: 'blob:original', release() { released += 1; } };
				},
				listVideoDerivatives: async () => [], loadVideoDerivative: async () => null,
			},
			async resolveProductVideoSource(request) {
				if (stage !== 'composition' || request.source.storageKey !== 'original') return null;
				entered.resolve();
				return retired.promise;
			},
			async resolveProductVideoPreviewMedia(request) {
				if (stage !== 'proxy' || request.source.storageKey !== 'original') return null;
				assert.equal(await request.hasOriginal(), true);
				entered.resolve();
				return retired.promise;
			},
			projectDurationFrames: () => 10,
			url: { createObjectURL: () => 'blob:replacement', revokeObjectURL() {} },
		});
		const oldActivation = service.activateVideoSource(source).then(value => ({ value }), error => ({ error }));
		try {
			await entered.promise;
			const replacement = { ...source, storageKey: 'replacement', timingAsset: null };
			project = { ...project, sources: [replacement] };
			assert.equal((await service.activateVideoSource(replacement))?.mediaUrl, 'blob:replacement');
		} finally { retired.reject(new Error('Superseded preparation failed')); }
		try {
			assert.deepEqual(await oldActivation, { value: null });
			assert.equal(service.getVideoSourceVisualData(source.id)?.mediaUrl, 'blob:replacement');
			assert.equal(released, stage === 'proxy' ? 1 : 0);
		} finally { await service.dispose(); }
	});
}
