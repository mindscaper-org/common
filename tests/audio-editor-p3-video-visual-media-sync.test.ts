/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectVisualService, type ProjectVisualProject, type ProjectVisualSource, type ProjectVisualStore } from '../src/common/editor/controller/document/project-visual-service.ts';
import { createVideoTimingAssetPublication } from '../src/common/editor/video-timing-asset.ts';
import { registeredVideoTimingIndex } from '../src/common/editor/video-source-time.ts';
import { deferred, remainsPending } from './helpers/async-test-control.ts';

function fixture(options: Readonly<{
	id?: string; proxy?: boolean; beforeActivation?: () => Promise<void>;
	derivatives?: Pick<ProjectVisualStore, 'listVideoDerivatives' | 'loadVideoDerivative'>;
	revokeObjectURL?: (url: string) => void;
}> = {}) {
	let project: ProjectVisualProject = { id: options.id ?? 'project', schemaVersion: 1, sources: [{ id: 'camera', kind: 'video', storageKey: 'original' }], clips: [], tracks: [] };
	let next = 0;
	const urls = new Map<string, Blob>(), revoked: string[] = [], reads: string[] = [];
	const bodies = new Map<string, Blob>(), readFailures = new Map<string, Error>();
	let held: ReturnType<typeof holdRead> | null = null;
	const missingSourceIds = new Set<string>(), offlineLinkedSourceIds = new Set<string>();
	const service = createProjectVisualService({
		getProject: () => project, captureProject: () => project.id, assertProject: token => { assert.equal(token, project.id); },
		missingSourceIds, offlineLinkedSourceIds,
		onVideoOriginalAvailable(sourceId) {
			missingSourceIds.delete(sourceId);
			offlineLinkedSourceIds.delete(sourceId);
		},
		sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
		projectDurationFrames: () => 48_000,
		resolveProductVideoPreviewMedia: options.proxy || options.beforeActivation ? async ({ source }) => {
			await options.beforeActivation?.();
			return source.proxyAttachment ? { mediaKind: 'proxy', body: new Blob(['proxy']) } : null;
		} : undefined,
		store: { async loadMediaAsset(key) {
			reads.push(key);
			const failure = readFailures.get(key);
			if (failure) throw failure;
			if (key === 'trimmed' && held) { held.entered.resolve(); return held.promise; }
			return bodies.get(key) ?? new Blob([key]); },
			listVideoDerivatives: async () => [], loadVideoDerivative: async () => null, ...options.derivatives },
		url: { createObjectURL(blob) { const url = `blob:${++next}`; urls.set(url, blob); return url; },
			revokeObjectURL(url) { revoked.push(url); options.revokeObjectURL?.(url); } },
	});
	return { service, reads, revoked, bodies, readFailures, missingSourceIds, offlineLinkedSourceIds,
		async activate(signal?: AbortSignal) {
			assert.ok(project.sources[0]);
			return service.activateVideoSource(project.sources[0], { signal });
		},
		change(storageKey: string) { this.update({ storageKey }); },
		update(fields: Partial<ProjectVisualSource>) { project = { ...project, sources: [{ ...project.sources[0]!, ...fields }] }; },
		remove() { project = { ...project, sources: [] }; },
		hold() { held = holdRead(); return held; },
		async body() { const url = service.getVideoSourceVisualData('camera')?.mediaUrl; assert.ok(url); const blob = urls.get(url); assert.ok(blob); return blob.text(); },
	};
}

function holdRead() { return { ...deferred<Blob>(), entered: deferred<void>() }; }

test('rewritten video media follows Undo while the trimmed body is still loading', async () => {
	const f = fixture();
	try {
		await f.activate(); f.change('trimmed'); const held = f.hold();
		const trimming = f.service.synchronizeVideoSources();
		await held.entered.promise;
		f.change('original'); assert.equal(await f.service.synchronizeVideoSources(), true);
		assert.equal(await f.body(), 'original');
		held.resolve(new Blob(['trimmed'])); assert.equal(await trimming, false);
		assert.equal(await f.body(), 'original');
		assert.deepEqual(f.reads, ['original', 'trimmed', 'original']);
	} finally { await f.service.dispose(); }
});

test('a transient replacement read is retried once on the next synchronization', async () => {
	const f = fixture();
	try {
		await f.activate();
		f.change('trimmed');
		f.readFailures.set('trimmed', new Error('Temporary video read failure'));
		await assert.rejects(f.service.synchronizeVideoSources(), /Temporary video read failure/u);
		assert.equal(f.service.getVideoSourceVisualData('camera')?.mediaUrl, null);
		f.readFailures.delete('trimmed');

		const held = f.hold();
		const retry = f.service.synchronizeVideoSources();
		try {
			await held.entered.promise;
			assert.equal(await f.service.synchronizeVideoSources(), false);
			assert.deepEqual(f.reads, ['original', 'trimmed', 'trimmed']);
		} finally { held.resolve(new Blob(['trimmed'])); }
		assert.equal(await retry, true);
		assert.equal(await f.body(), 'trimmed');
		assert.equal(await f.service.synchronizeVideoSources(), false);
		assert.deepEqual(f.reads, ['original', 'trimmed', 'trimmed']);
	} finally { await f.service.dispose(); }
});

test('explicit retirement removes pending automatic preview retry demand', async () => {
	const f = fixture();
	try {
		await f.activate();
		f.change('trimmed');
		f.readFailures.set('trimmed', new Error('Temporary video read failure'));
		await assert.rejects(f.service.synchronizeVideoSources(), /Temporary video read failure/u);
		await f.service.revokeVideoVisual('camera');
		f.readFailures.delete('trimmed');

		assert.equal(await f.service.synchronizeVideoSources(), false);
		assert.equal(f.service.getVideoSourceVisualData('camera')?.mediaUrl, null);
		assert.deepEqual(f.reads, ['original', 'trimmed']);
	} finally { await f.service.dispose(); }
});

test('an unchanged source that has never been playable does not retry on unrelated edits', async () => {
	const f = fixture();
	try {
		f.readFailures.set('original', new Error('Original is offline'));
		await assert.rejects(f.activate(), /Original is offline/u);
		assert.equal(await f.service.synchronizeVideoSources(), false);
		assert.deepEqual(f.reads, ['original']);
	} finally { await f.service.dispose(); }
});

test('Undo and Redo restore the exact timing asset from a video re-probe', async () => {
	const f = fixture();
	const contentSha256 = 'a'.repeat(64);
	const timing = createVideoTimingAssetPublication(contentSha256, {
		timescale: 1_000, presentationTicks: [0n, 40n, 130n], finalFrameDurationTicks: 30n,
	});
	const exact = { id: 'camera', contentSha256, timingAsset: timing.reference };
	f.bodies.set(timing.reference.storageKey, new Blob([Uint8Array.from(timing.bytes)]));
	try {
		f.update(exact);
		await f.activate();
		assert.deepEqual(registeredVideoTimingIndex(exact)?.presentationTicks, [0n, 40n, 130n]);
		f.update({ timingAsset: null });
		assert.equal(await f.service.synchronizeVideoSources({ restoreHistory: true }), true);
		assert.equal(registeredVideoTimingIndex(exact), undefined);
		f.update(exact);
		assert.equal(await f.service.synchronizeVideoSources({ restoreHistory: true }), true);
		assert.deepEqual(registeredVideoTimingIndex(exact)?.presentationTicks, [0n, 40n, 130n]);
	} finally { await f.service.dispose(); }
});

for (const sharedReference of [false, true]) {
	test(`disposing a preview preserves another project's timing with ${sharedReference ? 'a shared' : 'its own'} reference`, async () => {
		const earlier = fixture({ id: 'earlier-project' });
		const later = fixture({ id: 'later-project' });
		const contentSha256 = 'c'.repeat(64);
		const timing = (tick: bigint) => createVideoTimingAssetPublication(contentSha256, {
			timescale: 1_000, presentationTicks: [0n, tick], finalFrameDurationTicks: 40n,
		});
		const earlierTiming = timing(40n);
		const laterTiming = sharedReference ? earlierTiming : timing(80n);
		const earlierSource = { id: 'camera', contentSha256, timingAsset: earlierTiming.reference };
		const laterSource = { id: 'camera', contentSha256, timingAsset: laterTiming.reference };
		earlier.bodies.set(earlierTiming.reference.storageKey, new Blob([Uint8Array.from(earlierTiming.bytes)]));
		later.bodies.set(laterTiming.reference.storageKey, new Blob([Uint8Array.from(laterTiming.bytes)]));
		earlier.update(earlierSource);
		later.update(laterSource);
		try {
			await earlier.activate();
			await later.activate();
			const registered = registeredVideoTimingIndex(laterSource);
			assert.ok(registered);
			await earlier.service.dispose();
			assert.equal(registeredVideoTimingIndex(laterSource), registered);
			await later.service.revokeVideoVisual(laterSource.id);
			assert.equal(registeredVideoTimingIndex(laterSource), undefined);
			assert.equal(registeredVideoTimingIndex(earlierSource), undefined);
		} finally {
			await Promise.all([earlier.service.dispose(), later.service.dispose()]);
		}
	});
}

test('Undo and Redo follow the proxy attachment without changing the original', async () => {
	const f = fixture({ proxy: true });
	const proxyAttachment = { storageKey: 'proxy', sha256: 'a'.repeat(64) };
	try {
		f.update({ proxyAttachment });
		await f.activate();
		assert.equal(await f.body(), 'proxy');
		f.update({ proxyAttachment: null });
		assert.equal(await f.service.synchronizeVideoSources({ restoreHistory: true }), true);
		assert.equal(await f.body(), 'original');
		f.update({ proxyAttachment: { ...proxyAttachment } });
		assert.equal(await f.service.synchronizeVideoSources({ restoreHistory: true }), true);
		assert.equal(await f.body(), 'proxy');
		f.update({ proxyAttachment: { ...proxyAttachment } });
		assert.equal(await f.service.synchronizeVideoSources({ restoreHistory: true }), false);
		assert.deepEqual(f.reads, ['original']);
		assert.deepEqual(f.revoked, ['blob:1', 'blob:2']);
	} finally { await f.service.dispose(); }
});

test('history restoration reopens a proxy after its mutable attachment changes in place', async () => {
	const f = fixture({ proxy: true });
	const proxyAttachment = { storageKey: 'first-proxy', sha256: 'a'.repeat(64) };
	try {
		f.update({ proxyAttachment });
		const previous = await f.activate();
		assert.equal(previous?.mediaKind, 'proxy');
		proxyAttachment.storageKey = 'restored-proxy';
		assert.equal(f.service.getVideoSourceVisualData('camera')?.mediaUrl, null);
		assert.equal(await f.service.synchronizeVideoSources({ restoreHistory: true }), true);
		assert.equal(await f.body(), 'proxy');
		assert.equal(f.service.getVideoSourceVisualData('camera')?.mediaUrl, 'blob:2');
		assert.deepEqual(f.revoked, ['blob:1']);
		assert.equal(await f.service.synchronizeVideoSources({ restoreHistory: true }), false);
	} finally { await f.service.dispose(); }
});

test('ordinary edits with unchanged video media preserve their URL and avoid storage reads', async () => {
	const f = fixture();
	try {
		await f.activate(); f.change('original');
		assert.equal(await f.service.synchronizeVideoSources(), false);
		assert.equal(await f.body(), 'original');
		assert.deepEqual(f.reads, ['original']); assert.deepEqual(f.revoked, []);
	} finally { await f.service.dispose(); }
});

test('disposal during a media rewrite cannot republish the retired decoder', async () => {
	const f = fixture();
	await f.activate(); f.change('trimmed'); const held = f.hold();
	const pending = f.service.synchronizeVideoSources();
	await held.entered.promise;
	await f.service.dispose(); held.resolve(new Blob(['trimmed']));
	assert.equal(await pending, false);
	assert.equal(f.service.getVideoSourceVisualData('camera')?.mediaUrl, null);
	assert.deepEqual(f.revoked, ['blob:1']);
});

test('a retired product preview cannot start reading the original after yielding', async () => {
	let resume!: () => void;
	const gate = new Promise<void>((resolve) => { resume = resolve; });
	const entered = deferred<void>();
	const f = fixture({ beforeActivation: () => { entered.resolve(); return gate; } });
	const pending = f.activate();
	await entered.promise;
	await f.service.dispose();
	resume();
	await pending;
	assert.deepEqual(f.reads, []);
});

test('an already cancelled activation does not retire the valid activation it would replace', async () => {
	const f = fixture();
	f.change('trimmed');
	const held = f.hold();
	const admitted = f.activate();
	const reason = new Error('Cancel before opening another decoder.');
	try {
		await assert.rejects(f.activate(AbortSignal.abort(reason)), (error) => error === reason);
		held.resolve(new Blob(['trimmed']));
		assert.ok(await admitted);
		assert.equal(await f.body(), 'trimmed');
		assert.deepEqual(f.reads, ['trimmed']);
	} finally { await f.service.dispose(); }
});

for (const change of ['replace', 'remove'] as const) {
	test(`an active original read stops when the same project ${change}s that source`, async () => {
		const f = fixture();
		f.change('trimmed');
		const held = f.hold();
		const pending = f.activate();
		try {
			await held.entered.promise;
			if (change === 'remove') f.remove();
			else f.change('replacement');
			held.resolve(new Blob(['trimmed']));
			assert.equal(await pending, null);
			assert.equal(f.service.getVideoSourceVisualData('camera')?.mediaUrl ?? null, null);
			assert.deepEqual(f.revoked, []);
		} finally { await f.service.dispose(); }
	});
}

for (const changed of ['timing', 'proxy'] as const) {
	test(`an in-flight preview cannot publish after its source ${changed} changes`, async () => {
		let resume!: () => void;
		const gate = new Promise<void>((resolve) => { resume = resolve; });
		const f = fixture({ beforeActivation: () => gate });
		const contentSha256 = 'd'.repeat(64);
		const timing = createVideoTimingAssetPublication(contentSha256, {
			timescale: 1_000, presentationTicks: [0n, 40n], finalFrameDurationTicks: 40n,
		});
		const source = { id: 'camera', contentSha256, timingAsset: timing.reference };
		f.bodies.set(timing.reference.storageKey, new Blob([Uint8Array.from(timing.bytes)]));
		f.update(changed === 'timing' ? source : { proxyAttachment: { storageKey: 'proxy', sha256: 'a'.repeat(64) } });
		const pending = f.activate();
		try {
			f.update(changed === 'timing' ? { timingAsset: null } : { proxyAttachment: null });
			resume();
			assert.equal(await pending, null);
			assert.equal(f.service.getVideoSourceVisualData('camera')?.mediaUrl ?? null, null);
			assert.equal(registeredVideoTimingIndex(source), undefined);
			assert.equal(await f.service.synchronizeVideoSources({ restoreHistory: true }), true);
			assert.equal(await f.body(), 'original');
		} finally { await f.service.dispose(); }
	});
}

test('replacement thumbnails wait for the visual that owns their original media', async () => {
	const f = fixture();
	const original = await f.activate();
	assert.ok(original);
	f.change('trimmed');
	const held = f.hold();
	const pending = f.activate();
	const source = { id: 'camera', kind: 'video', storageKey: 'trimmed' };
	const derivative = { type: 'thumbnail', timestamp: 0, blob: new Blob(['new picture']) };
	try {
		await held.entered.promise;
		assert.equal(f.service.publishVideoSourceDerivative(source, derivative), false);
		assert.equal(f.service.getVideoSourceVisualData('camera')?.mediaUrl, null);
		assert.deepEqual(f.revoked, []);
		assert.deepEqual(f.service.getVideoSourceVisualData('camera')?.thumbnails, []);
		held.resolve(new Blob(['trimmed']));
		assert.ok(await pending);
		assert.equal(await f.body(), 'trimmed');
		assert.equal(f.service.publishVideoSourceDerivative(source, derivative), true);
		assert.equal(f.service.getVideoSourceVisualData('camera')?.thumbnails.length, 1);
	} finally {
		held.resolve(new Blob(['trimmed']));
		await pending.catch(() => undefined);
		await f.service.dispose();
	}
});

test('a failed source refresh joins and publishes another successful refresh', async () => {
	const sources: ProjectVisualSource[] = [
		{ id: 'camera-a', kind: 'video', storageKey: 'original-a' },
		{ id: 'camera-b', kind: 'video', storageKey: 'original-b' },
	];
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 1, sources, clips: [], tracks: [] };
	const failure = new Error('Camera A read failed');
	const secondRead = deferred<Blob>();
	const secondEntered = deferred<void>();
	const published: (string | null | undefined)[] = [];
	let next = 0;
	const service = createProjectVisualService({
		getProject: () => project, captureProject: () => project.id, assertProject: token => { assert.equal(token, project.id); },
		missingSourceIds: new Set(), sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
		projectDurationFrames: () => 48_000,
		store: { async loadMediaAsset(key) {
			if (key === 'replacement-a') throw failure;
			if (key === 'replacement-b') {
				secondEntered.resolve();
				return secondRead.promise;
			}
			return new Blob([key]);
		}, listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
		url: { createObjectURL: () => `blob:${++next}`, revokeObjectURL() {} },
	});
	try {
		for (const source of sources) await service.activateVideoSource(source);
		project = { ...project, sources: [
			{ ...sources[0]!, storageKey: 'replacement-a' },
			{ ...sources[1]!, storageKey: 'replacement-b' },
		] };
		const sync = assert.rejects(service.synchronizeVideoSources({
			onVisualChange() { published.push(service.getVideoSourceVisualData('camera-b')?.mediaUrl); },
		}), (error) => error === failure);
		try {
			await secondEntered.promise;
			assert.equal(await remainsPending(sync), true);
		} finally {
			secondRead.resolve(new Blob(['replacement-b']));
			await sync;
		}
		assert.deepEqual(published, ['blob:3']);
		assert.equal(service.getVideoSourceVisualData('camera-a')?.mediaUrl, null);
	} finally { await service.dispose(); }
});

for (const storageKey of ['trimmed', 'replacement']) {
	test(`a staged preview follows a newly published source with ${storageKey} media`, async () => {
		const f = fixture();
		f.remove();
		const staged = { id: 'camera', kind: 'video', storageKey: 'trimmed' };
		const held = f.hold();
		const pending = f.service.activateVideoSource(staged);
		try {
			f.update({ ...staged, storageKey });
			held.resolve(new Blob(['trimmed']));
			const result = await pending;
			if (storageKey === staged.storageKey) {
				assert.ok(result);
				assert.equal(await f.body(), 'trimmed');
			} else {
				assert.equal(result, null);
				assert.equal(f.service.getVideoSourceVisualData('camera')?.mediaUrl, null);
				assert.ok(await f.activate());
				assert.equal(await f.body(), 'replacement');
			}
		} finally { await f.service.dispose(); }
	});
}

test('removing a video source retires its decoder and exact timing until Undo', async () => {
	const f = fixture();
	const digest = '3'.repeat(64);
	const timing = createVideoTimingAssetPublication(digest, {
		timescale: 1_000, presentationTicks: [0n, 40n], finalFrameDurationTicks: 40n,
	});
	const source = { id: 'camera', kind: 'video', storageKey: 'original', contentSha256: digest, timingAsset: timing.reference };
	f.update(source);
	f.bodies.set(timing.reference.storageKey, new Blob([Uint8Array.from(timing.bytes)]));
	try {
		const initial = await f.activate();
		assert.ok(initial?.mediaUrl);
		assert.ok(registeredVideoTimingIndex(source));

		f.remove();
		assert.equal(await f.service.synchronizeVideoSources(), true);
		assert.deepEqual(f.revoked, [initial.mediaUrl]);
		assert.equal(registeredVideoTimingIndex(source), undefined);
		assert.equal(await f.service.synchronizeVideoSources(), false);

		f.update(source);
		assert.equal(await f.service.synchronizeVideoSources({ restoreHistory: true }), true);
		assert.notEqual(f.service.getVideoSourceVisualData(source.id)?.mediaUrl, initial.mediaUrl);
		assert.equal(await f.body(), 'original');
		assert.ok(registeredVideoTimingIndex(source));
	} finally { await f.service.dispose(); }
});

test('synchronization leaves an unattached staged video preview available for publication', async () => {
	const f = fixture();
	f.remove();
	const staged = { id: 'camera', kind: 'video', storageKey: 'original' };
	try {
		const visual = await f.service.activateVideoSource(staged);
		assert.ok(visual?.mediaUrl);
		assert.equal(await f.service.synchronizeVideoSources(), false);
		assert.deepEqual(f.revoked, []);
		f.update(staged);
		assert.equal(await f.service.synchronizeVideoSources(), false);
		assert.equal(f.service.getVideoSourceVisualData(staged.id)?.mediaUrl, visual.mediaUrl);
		f.remove();
		assert.equal(await f.service.synchronizeVideoSources(), true);
		assert.deepEqual(f.revoked, [visual.mediaUrl]);
	} finally { await f.service.dispose(); }
});

test('a superseded replacement read cannot report a failure after Undo restores the original', async () => {
	const f = fixture();
	const failure = new Error('Superseded media read failed');
	try {
		await f.activate();
		f.change('trimmed');
		const held = f.hold();
		const replacement = f.service.synchronizeVideoSources();
		const outcome = replacement.then(value => ({ value }), error => ({ error }));
		try {
			await held.entered.promise;
			f.change('original');
			assert.equal(await f.service.synchronizeVideoSources({ restoreHistory: true }), true);
			assert.equal(await f.body(), 'original');
		} finally { held.reject(failure); }
		assert.deepEqual(await outcome, { value: false });
		assert.equal(await f.body(), 'original');
	} finally { await f.service.dispose(); }
});

for (const proxy of [false, true]) {
	test(`a synchronized ${proxy ? 'proxy preserves' : 'replacement original clears'} the prior missing-source marker`, async () => {
		const f = fixture({ proxy });
		try {
			f.readFailures.set('original', new Error('Stored original unavailable'));
			await assert.rejects(f.activate(), /Stored original unavailable/u);
			f.missingSourceIds.add('camera');
			f.offlineLinkedSourceIds.add('camera');
			const source = { id: 'camera', kind: 'video', storageKey: proxy ? 'original' : 'replacement' };
			f.update({ ...source, ...(proxy ? { proxyAttachment: { storageKey: 'proxy' } } : {}) });

			assert.equal(await f.service.synchronizeVideoSources({ restoreHistory: true }), true);
			assert.equal(await f.body(), proxy ? 'proxy' : 'replacement');
			assert.equal(f.service.getVideoSourceVisualData('camera')?.available, true);
			assert.equal(f.missingSourceIds.has('camera'), proxy);
			assert.equal(f.offlineLinkedSourceIds.has('camera'), proxy);
			assert.equal(f.service.hasMissingTimelineSources({ sources: [source], clips: [{ sourceId: source.id }] }), proxy);
		} finally { await f.service.dispose(); }
	});
}

for (const stage of ['listing', 'body', 'cleanup'] as const) {
	test(`retired filmstrip ${stage} leaves the replacement visual intact`, async () => {
		const entered = deferred<void>();
		const stored = deferred<never>();
		const cacheError = new Error('Filmstrip cache read failed');
		const cleanupError = new Error('The old preview URL could not be revoked');
		const f = fixture({
			derivatives: {
				async listVideoDerivatives(sourceId) {
					if (sourceId !== 'trimmed') return [];
					if (stage !== 'listing') return [{ type: 'thumbnail', timestamp: 0 }];
					entered.resolve();
					return stored.promise;
				},
				async loadVideoDerivative() {
					entered.resolve();
					return stored.promise;
				},
			},
			revokeObjectURL(url) { if (stage === 'cleanup' && url === 'blob:2') throw cleanupError; },
		});
		try {
			await f.activate();
			f.change('trimmed');
			const pending = f.service.synchronizeVideoSources();
			const outcome = pending.then(value => ({ value }), error => ({ error }));
			try {
				await entered.promise;
				f.change('original');
				const restored = f.service.synchronizeVideoSources({ restoreHistory: true });
				if (stage === 'cleanup') await assert.rejects(restored, (error: unknown) => error === cleanupError);
				else assert.equal(await restored, true);
			} finally { stored.reject(cacheError); }
			assert.deepEqual(await outcome, { value: false });
			assert.deepEqual(f.revoked, ['blob:1', 'blob:2']);
			assert.equal(await f.body(), 'original');
		} finally { await f.service.dispose(); }
	});
}

test('resetting visuals permits a fresh activation of the same ID while the old read is pending', async () => {
	const f = fixture();
	f.change('trimmed');
	const held = f.hold();
	const older = f.activate();
	try {
		await held.entered.promise;
		await f.service.revokeVideoVisuals();
		f.change('original');
		assert.ok(await f.activate());
		held.resolve(new Blob(['trimmed']));
		assert.equal(await older, null);
		assert.equal(await f.body(), 'original');
		assert.deepEqual(f.reads, ['trimmed', 'original']);
	} finally {
		held.resolve(new Blob(['trimmed']));
		await older;
		await f.service.dispose();
	}
});
