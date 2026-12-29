/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createProjectVisualService, type ProjectVisualProject } from '../src/common/editor/controller/document/project-visual-service.ts';
import { createVideoTimingAssetPublication, decodeVideoTimingAsset } from '../src/common/editor/video-timing-asset.ts';
import { registeredVideoTimingIndex } from '../src/common/editor/video-source-time.ts';
import { deferred, remainsPending } from './helpers/async-test-control.ts';
import { fixtureError } from './helpers/fixture-error.ts';

test('a replaced composition cannot exempt missing media or appear in Source Monitor, timeline or Bin', async (context) => {
	const source = { id: 'source', kind: 'video', storageKey: 'virtual' };
	const replacement = { ...source, storageKey: 'missing-original' };
	const clip = { id: 'clip', sourceId: source.id, kind: 'video' };
	const bin = { ...clip, id: 'bin', binItemId: 'item' };
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 17, sources: [source], clips: [clip], tracks: [], projectBin: { clips: [bin] } };
	const timing = createVideoTimingAssetPublication('f'.repeat(64), {
		timescale: 1_000, presentationTicks: [0n, 40n], finalFrameDurationTicks: 40n,
	});
	const service = createProjectVisualService({ getProject: () => project, captureProject: () => null, assertProject() {},
		resolveProductVideoSource: async () => ({ mediaKind: 'composition', timingIndex: decodeVideoTimingAsset(timing.bytes) }),
		missingSourceIds: new Set([source.id]), sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
		projectDurationFrames: () => 10,
		store: { loadMediaAsset: async () => null, listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
		url: { createObjectURL: () => null, revokeObjectURL() {} },
	});
	context.after(() => service.dispose());
	assert.equal((await service.activateVideoSource(source))?.mediaKind, 'composition');
	assert.equal(service.hasMissingTimelineSources(), false);
	assert.equal(service.getVideoSourceVisualData(source.id)?.available, true);
	const staged = { ...project, sources: [replacement] };
	assert.equal(service.hasMissingTimelineSources(staged), true);
	project = staged;
	assert.equal(service.getVideoSourceVisualData(source.id)?.available, false);
	assert.equal(service.getClipVisualData(clip.id)?.available, false);
	assert.equal(service.getProjectBinClipVisualData(bin.id)?.mediaKind, undefined);
});

test('a same-original proxy change invalidates the previously published picture and admission', async (context) => {
	const source = { id: 'video', kind: 'video', storageKey: 'original', proxyAttachment: { storageKey: 'proxy-old' } };
	const clip = { id: 'clip', sourceId: source.id, kind: 'video' };
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 17, sources: [source], clips: [clip], tracks: [] };
	const service = createProjectVisualService({ getProject: () => project, captureProject: () => null, assertProject() {},
		resolveProductVideoPreviewMedia: async () => ({ mediaKind: 'proxy', body: new Blob(['proxy']) }),
		missingSourceIds: new Set([source.id]), sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
		projectDurationFrames: () => 10,
		store: { loadMediaAsset: async () => null, listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
		url: { createObjectURL: () => 'blob:proxy', revokeObjectURL() {} },
	});
	context.after(() => service.dispose());
	assert.equal((await service.activateVideoSource(source))?.mediaKind, 'proxy');
	const equivalent = { ...source, proxyAttachment: { ...source.proxyAttachment } };
	project = { ...project, sources: [equivalent] };
	assert.equal(service.getClipVisualData(clip.id)?.mediaUrl, 'blob:proxy');
	assert.equal(service.hasMissingTimelineSources(project, { allowVerifiedVideoProxy: true }), false);
	project = { ...project, sources: [source] };
	source.proxyAttachment.storageKey = 'proxy-new';
	assert.equal(service.hasMissingTimelineSources(project, { allowVerifiedVideoProxy: true }), true);
	assert.equal(service.getClipVisualData(clip.id)?.mediaUrl, null);
	assert.equal(service.getVideoSourceVisualData(source.id)?.available, false);
});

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
	const refusal = fixtureError('Proxy mode is unavailable.', {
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

test('exact playback waits for a restored camera while an unrelated preview stays pending', async () => {
	const contentSha256 = 'f'.repeat(64);
	const timing = createVideoTimingAssetPublication(contentSha256, {
		timescale: 1_000, presentationTicks: [0n, 40n], finalFrameDurationTicks: 40n,
	});
	const camera = { id: 'camera', kind: 'video', storageKey: 'camera', contentSha256, timingAsset: timing.reference };
	const other = { id: 'other', kind: 'video', storageKey: 'other' };
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 1, sources: [camera], clips: [], tracks: [] };
	const cameraRead = deferred<Blob>(), otherRead = deferred<Blob>();
	const timingBlob = new Blob([Uint8Array.from(timing.bytes)]);
	let restoring = false;
	let urlIndex = 0;
	const service = createProjectVisualService({
		getProject: () => project, captureProject: () => project.id, assertProject: token => { assert.equal(token, project.id); },
		missingSourceIds: new Set(), sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
		projectDurationFrames: () => 48_000,
		store: { async loadMediaAsset(key) {
			if (key === timing.reference.storageKey) return restoring ? cameraRead.promise : timingBlob;
			return key === 'other' ? otherRead.promise : new Blob(['camera']);
		}, listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
		url: { createObjectURL: () => `blob:${++urlIndex}`, revokeObjectURL() {} },
	});
	await service.activateVideoSource(camera);
	project = { ...project, sources: [] };
	await service.synchronizeVideoSources();
	assert.equal(registeredVideoTimingIndex(camera), undefined);

	restoring = true;
	project = { ...project, sources: [camera, other] };
	const restoringCamera = service.synchronizeVideoSources({ restoreHistory: true });
	const openingOther = service.activateVideoSource(other);
	try {
		const ready = service.waitForVideoActivations([camera.id]);
		assert.equal(await remainsPending(ready), true);
		cameraRead.resolve(timingBlob);
		await ready;
		assert.ok(registeredVideoTimingIndex(camera));
		assert.equal(await remainsPending(openingOther), true);
	} finally {
		cameraRead.resolve(timingBlob);
		otherRead.resolve(new Blob(['other']));
		await Promise.allSettled([restoringCamera, openingOther]);
		await service.dispose();
	}
});

for (const change of ['update the record', 'replace the row'] as const) {
	test(`in-place source changes stop a pending original read when they ${change}`, async (context) => {
		const source = { id: 'camera', kind: 'video', storageKey: 'old' };
		const sources = [source];
		const project = { id: 'project', schemaVersion: 1, sources, clips: [], tracks: [] };
		const entered = deferred<void>(), original = deferred<Blob>();
		const reads: string[] = [];
		let allocated = 0;
		const service = createProjectVisualService({ getProject: () => project, captureProject: () => null, assertProject() {},
			missingSourceIds: new Set(), sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
			projectDurationFrames: () => 10,
			store: { async loadMediaAsset(key) {
				reads.push(key);
				if (key === 'old') { entered.resolve(); return original.promise; }
				return new Blob([key]);
			}, listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
			url: { createObjectURL: () => `blob:${++allocated}`, revokeObjectURL() {} },
		});
		context.after(() => service.dispose());
		const pending = service.activateVideoSource(source);
		await entered.promise;
		if (change === 'update the record') source.storageKey = 'accepted';
		else sources[0] = { ...source, storageKey: 'accepted' };
		original.resolve(new Blob(['old']));
		assert.equal(await pending, null);
		assert.equal(allocated, 0);
		assert.equal(await service.synchronizeVideoSources(), true);
		assert.equal(service.getVideoSourceVisualData(source.id)?.mediaUrl, 'blob:1');
		assert.deepEqual(reads, ['old', 'accepted']);
	});
}

test('original recovery cannot publish a preview retired by its recovery callback', async (context) => {
	const source = { id: 'camera', kind: 'video', storageKey: 'original' };
	const project = { id: 'project', schemaVersion: 1, sources: [source], clips: [], tracks: [] };
	const missing = new Set([source.id]);
	const revoked: string[] = [];
	let retirement: Promise<void> | undefined;
	const service = createProjectVisualService({ getProject: () => project, captureProject: () => null, assertProject() {},
		missingSourceIds: missing, sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
		onVideoOriginalAvailable(id) { missing.delete(id); retirement = service.revokeVideoVisuals(); },
		projectDurationFrames: () => 10,
		store: { loadMediaAsset: async () => new Blob(['original']), listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
		url: { createObjectURL: () => 'blob:original', revokeObjectURL: url => { revoked.push(url); } },
	});
	context.after(() => service.dispose());
	const result = await service.activateVideoSource(source);
	assert.ok(retirement);
	await retirement;
	assert.equal(result, null);
	assert.equal(service.getVideoSourceVisualData(source.id)?.mediaUrl, null);
	assert.deepEqual(revoked, ['blob:original']);
});
