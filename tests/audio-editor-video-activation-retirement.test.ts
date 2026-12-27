/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createProjectVisualService, type ProjectVisualProject, type ProjectVisualServiceDependencies } from '../src/common/editor/controller/document/project-visual-service.ts';
import { deferred, remainsPending, waitFor } from './helpers/async-test-control.ts';

const source = { kind: 'video', id: 'camera', storageKey: 'camera-original' };
const project = { id: 'project', schemaVersion: 1, sources: [source], clips: [], tracks: [] };

function fixture(overrides: Partial<ProjectVisualServiceDependencies> = {}) {
	const revoked: string[] = [];
	let nextUrl = 0;
	const service = createProjectVisualService({
		getProject: () => project, captureProject: () => project.id,
		assertProject: token => { assert.equal(token, project.id); },
		missingSourceIds: new Set(), sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
		projectDurationFrames: () => 10,
		store: {
			loadMediaAsset: async () => new Blob(['video']),
			listVideoDerivatives: async () => [], loadVideoDerivative: async () => null,
		},
		url: { createObjectURL: () => `blob:${++nextUrl}`, revokeObjectURL: url => { revoked.push(url); } },
		...overrides,
	});
	return { service, revoked };
}

for (const stage of ['proxy', 'derivatives'] as const) {
	test(`project close releases a native original held during unfinished ${stage} preparation`, async () => {
		const entered = deferred<void>(), unblock = deferred<void>();
		let releases = 0;
		const { service } = fixture({
			store: {
				loadMediaAsset: async () => null,
				leaseLinkedVideoOriginalPlayback: async () => ({ binding: null, mediaUrl: 'linked:camera', release() { releases += 1; } }),
				async listVideoDerivatives() {
					entered.resolve();
					await unblock.promise;
					return [];
				},
				loadVideoDerivative: async () => null,
			},
			...(stage === 'proxy' ? { async resolveProductVideoPreviewMedia({ hasOriginal }) {
				assert.equal(await hasOriginal(), true);
				entered.resolve();
				await unblock.promise;
				return null;
			} } : {}),
		});
		const activation = service.activateVideoSource(source);
		try {
			await entered.promise;
			await service.dispose();
			assert.equal(releases, 1, 'close releases the admitted native lease while the read is still blocked');
		} finally {
			unblock.resolve();
			assert.equal(await activation, null);
			await service.dispose();
		}
		assert.equal(releases, 1);
	});
}

for (const retireBy of ['source removal', 'replacement'] as const) {
	test(`${retireBy} revokes provisional playback and filmstrip URLs`, async () => {
		const entered = deferred<void>(), unblock = deferred<Blob>();
		const replacement = { ...source, storageKey: 'replacement' };
		let current: ProjectVisualProject = project;
		const { service, revoked } = fixture({ getProject: () => current, store: {
			loadMediaAsset: async () => new Blob(['video']),
			listVideoDerivatives: async key => key === source.storageKey ? [
				{ type: 'thumbnail', timestamp: 0 }, { type: 'thumbnail', timestamp: 1 },
			] : [],
			async loadVideoDerivative(_key, derivative) {
				if (derivative.timestamp === 0) return new Blob(['first frame']);
				entered.resolve();
				return unblock.promise;
			},
		} });
		const activation = service.activateVideoSource(source);
		try {
			await entered.promise;
			if (retireBy === 'source removal') {
				current = { ...project, sources: [] };
				await service.synchronizeVideoSources();
			} else {
				current = { ...project, sources: [replacement] };
				assert.equal((await service.activateVideoSource(replacement))?.mediaUrl, 'blob:3');
			}
			assert.deepEqual(revoked, ['blob:1', 'blob:2']);
		} finally {
			unblock.resolve(new Blob(['late frame']));
			assert.equal(await activation, null);
			assert.deepEqual(revoked, ['blob:1', 'blob:2']);
			await service.dispose();
		}
	});
}

test('a late native lease closes while its retired proxy resolver is still blocked', async () => {
	const acquiring = deferred<void>(), admitLease = deferred<void>();
	const checked = deferred<void>(), unblockResolver = deferred<void>();
	let releases = 0;
	const { service } = fixture({
		store: {
			loadMediaAsset: async () => null,
			async leaseLinkedVideoOriginalPlayback() {
				acquiring.resolve();
				await admitLease.promise;
				return { binding: null, mediaUrl: 'linked:camera', release() { releases += 1; } };
			},
			listVideoDerivatives: async () => [], loadVideoDerivative: async () => null,
		},
		async resolveProductVideoPreviewMedia({ hasOriginal }) {
			assert.equal(await hasOriginal(), false);
			checked.resolve();
			await unblockResolver.promise;
			return null;
		},
	});
	const activation = service.activateVideoSource(source);
	try {
		await acquiring.promise;
		await service.dispose();
		admitLease.resolve();
		await checked.promise;
		assert.equal(releases, 1);
	} finally {
		admitLease.resolve();
		unblockResolver.resolve();
		assert.equal(await activation, null);
		await service.dispose();
	}
	assert.equal(releases, 1);
});

for (const mode of ['original', 'proxy'] as const) {
	test(`an unallocated ${mode} playback URL cannot publish a ready video`, async (context) => {
		let listed = 0;
		const { service } = fixture({
			store: {
				loadMediaAsset: async () => new Blob(['video']),
				async listVideoDerivatives() { listed += 1; return []; },
				loadVideoDerivative: async () => null,
			},
			...(mode === 'proxy' ? { resolveProductVideoPreviewMedia: async () => ({ mediaKind: 'proxy', body: new Blob(['proxy']) }) } : {}),
			url: { createObjectURL: () => null, revokeObjectURL() {} },
		});
		context.after(() => service.dispose());
		await assert.rejects(service.activateVideoSource(source), /playback.*URL/iu);
		assert.equal(listed, 0);
		assert.equal(service.getVideoSourceVisualData(source.id)?.mediaUrl, null);
	});
}

test('waiting for required cameras follows a superseded activation to its replacement', async () => {
	const replacement = { ...source, storageKey: 'replacement' };
	const firstRead = deferred<Blob>(), replacementRead = deferred<Blob>(), entered = deferred<void>();
	let current: ProjectVisualProject = project;
	const { service } = fixture({ getProject: () => current, store: {
		async loadMediaAsset(key) {
			if (key === replacement.storageKey) return replacementRead.promise;
			entered.resolve();
			return firstRead.promise;
		},
		listVideoDerivatives: async () => [], loadVideoDerivative: async () => null,
	} });
	const first = service.activateVideoSource(source);
	await entered.promise;
	let ready = false;
	const waiting = service.waitForVideoActivations([source.id]).then(() => { ready = true; });
	current = { ...project, sources: [replacement] };
	const next = service.activateVideoSource(replacement);
	try {
		assert.equal(await remainsPending(waiting), true);
		replacementRead.resolve(new Blob(['replacement']));
		assert.equal((await next)?.mediaUrl, 'blob:1');
		await waitFor(() => ready, 'replacement camera readiness while its predecessor is blocked', { turns: 10 });
	} finally {
		replacementRead.resolve(new Blob(['replacement']));
		firstRead.resolve(new Blob(['retired camera']));
		assert.equal(await first, null);
		await Promise.all([waiting, next]);
		await service.dispose();
	}
});

test('a replaced camera failure reaches readiness while another required camera is still loading', async () => {
	const replacement = { ...source, storageKey: 'replacement' };
	const other = { ...source, id: 'other', storageKey: 'other' };
	const blocked = deferred<Blob>(), entered = deferred<void>();
	const refusal = new Error('Replacement original failed');
	let current: ProjectVisualProject = { ...project, sources: [source, other] };
	let enteredReads = 0;
	const { service } = fixture({ getProject: () => current, store: {
		async loadMediaAsset(key) {
			if (key === replacement.storageKey) throw refusal;
			if (++enteredReads === 2) entered.resolve();
			return blocked.promise;
		},
		listVideoDerivatives: async () => [], loadVideoDerivative: async () => null,
	} });
	const first = service.activateVideoSource(source), unrelated = service.activateVideoSource(other);
	await entered.promise;
	let failure: unknown;
	const waiting = service.waitForVideoActivations([source.id, other.id]).catch((error: unknown) => { failure = error; });
	try {
		current = { ...project, sources: [replacement, other] };
		await assert.rejects(service.activateVideoSource(replacement), (error: unknown) => error === refusal);
		await waitFor(() => failure === refusal, 'replacement camera failure', { turns: 10 });
	} finally {
		blocked.resolve(new Blob(['video']));
		await Promise.all([first, unrelated, waiting]);
		await service.dispose();
	}
});

test('aborting unfinished preview work promptly releases its admitted playback URL', async () => {
	const entered = deferred<void>(), unblock = deferred<void>();
	const controller = new AbortController();
	const { service, revoked } = fixture({ store: {
		loadMediaAsset: async () => new Blob(['video']),
		async listVideoDerivatives() { entered.resolve(); await unblock.promise; return []; },
		loadVideoDerivative: async () => null,
	} });
	const activation = service.activateVideoSource(source, { signal: controller.signal });
	const outcome = assert.rejects(activation, { name: 'AbortError' });
	try {
		await entered.promise;
		controller.abort();
		await waitFor(() => revoked.length > 0, 'aborted preview resource retirement', { turns: 10 });
		assert.deepEqual(revoked, ['blob:1']);
	} finally {
		unblock.resolve();
		await outcome;
		await service.dispose();
	}
	assert.deepEqual(revoked, ['blob:1']);
});

test('aborting and closing the same preview reports one failed lease release', async () => {
	const entered = deferred<void>(), unblock = deferred<void>();
	const controller = new AbortController();
	const refusal = new Error('The native playback lease failed to release');
	let releases = 0;
	const { service } = fixture({ store: {
		loadMediaAsset: async () => null,
		leaseLinkedVideoOriginalPlayback: async () => ({ binding: null, mediaUrl: 'linked:camera', release() { releases += 1; throw refusal; } }),
		async listVideoDerivatives() { entered.resolve(); await unblock.promise; return []; },
		loadVideoDerivative: async () => null,
	} });
	const activation = assert.rejects(service.activateVideoSource(source, { signal: controller.signal }), { name: 'AbortError' });
	try {
		await entered.promise;
		controller.abort();
		await assert.rejects(service.dispose(), (error: unknown) => error === refusal);
		assert.equal(releases, 1);
	} finally {
		unblock.resolve();
		await activation;
	}
});

for (const transport of ['managed', 'linked'] as const) {
	for (const stage of ['listing', 'body'] as const) {
		test(`cancelling activation settles during a stalled ${transport} filmstrip ${stage} read`, async () => {
			const entered = deferred<void>(), blocked = deferred<never>();
			const controller = new AbortController();
			const reason = new Error('Filmstrip activation was cancelled');
			let leaseReleases = 0, settled = false;
			const list = async () => {
				if (stage === 'body') return [{ type: 'thumbnail', timestamp: 0 }];
				entered.resolve();
				return blocked.promise;
			};
			const load = async () => { entered.resolve(); return blocked.promise; };
			const { service, revoked } = fixture({ store: {
				loadMediaAsset: async () => transport === 'managed' ? new Blob(['video']) : null,
				...(transport === 'linked' ? {
					leaseLinkedVideoOriginalPlayback: async () => ({ binding: {}, mediaUrl: 'linked:camera', release() { leaseReleases += 1; } }),
					listLinkedVideoDerivatives: list, loadLinkedVideoDerivative: load,
				} : {}),
				listVideoDerivatives: list, loadVideoDerivative: load,
			} });
			const outcome = assert.rejects(service.activateVideoSource(source, { signal: controller.signal }), (error: unknown) => error === reason)
				.then(() => { settled = true; });
			try {
				await entered.promise;
				controller.abort(reason);
				await waitFor(() => settled, 'activation settlement while filmstrip storage is pending', { turns: 10 });
				assert.deepEqual(revoked, transport === 'managed' ? ['blob:1'] : []);
				assert.equal(leaseReleases, transport === 'linked' ? 1 : 0);
			} finally {
				blocked.reject(new Error('Filmstrip storage rejected after cancellation'));
				await outcome;
				await service.dispose();
			}
		});
	}
}

for (const retireBy of ['source removal', 'replacement'] as const) {
	test(`${retireBy} settles a retired preview while its filmstrip listing is stalled`, async () => {
		const entered = deferred<void>(), blocked = deferred<never>();
		const replacement = { ...source, storageKey: 'replacement' };
		let current: ProjectVisualProject = project;
		let settled = false;
		const { service, revoked } = fixture({ getProject: () => current, store: {
			loadMediaAsset: async () => new Blob(['video']),
			async listVideoDerivatives(key) {
				if (key !== source.storageKey) return [];
				entered.resolve();
				return blocked.promise;
			},
			loadVideoDerivative: async () => null,
		} });
		const outcome = service.activateVideoSource(source).then(result => { settled = true; return result; });
		try {
			await entered.promise;
			if (retireBy === 'source removal') {
				current = { ...project, sources: [] };
				await service.synchronizeVideoSources();
			} else {
				current = { ...project, sources: [replacement] };
				assert.equal((await service.activateVideoSource(replacement))?.mediaUrl, 'blob:2');
			}
			await waitFor(() => settled, 'retired preview settlement while filmstrip storage is pending', { turns: 10 });
			assert.equal(await outcome, null);
			assert.deepEqual(revoked, ['blob:1']);
		} finally {
			blocked.reject(new Error('Filmstrip storage rejected after retirement'));
			await outcome;
			await service.dispose();
		}
	});
}
