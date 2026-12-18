/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createOfflineTimelineSourceRecovery } from '../src/common/editor/controller/source/internal/offline-timeline-sources.ts';
import { LinkedOriginalRegistryUnavailableError } from '../src/common/editor/storage/linked-original-registry-unavailable.ts';

const audio = { id: 'audio', kind: 'audio', storageKey: 'linked-pcm' };
const video = { id: 'video', kind: 'video' };
const bin = { id: 'bin', kind: 'audio' };
const unrelated = { id: 'unrelated', kind: 'audio' };
const project = {
	id: 'project', sources: [audio, video, bin, unrelated],
	clips: [audio, video, unrelated].map(({ id }) => ({ id: `clip-${id}`, sourceId: id })),
};

test('recovery retries only offline timeline originals and leaves failures missing', async () => {
	const missingSourceIds = new Set([audio.id, video.id, bin.id, unrelated.id]);
	const offlineLinkedSourceIds = new Set([audio.id, video.id, bin.id]);
	const calls: unknown[] = [];
	let registryAvailable = false;
	const recover = createOfflineTimelineSourceRecovery({
		state: { missingSourceIds }, offlineLinkedSourceIds,
		sourceBuffers: { delete: (id) => { calls.push(['evict-buffer', id]); return true; } },
		activateVideoSource: (source) => { calls.push(['video', source]); return { mediaUrl: 'verified-video' }; },
		store: {
			getLinkedAudioOriginalMetadata: (projectId, source) => {
				calls.push(['binding', projectId, source]);
				return { locatorId: 'original' };
			},
			getSourceMetadata: (key) => ({ id: key }),
			openSourceReadSession: (key) => {
				calls.push(['open', key]);
				if (!registryAvailable) throw new LinkedOriginalRegistryUnavailableError();
				return { release: () => { calls.push(['release', key]); } };
			},
		},
	}, (source, metadata) => { calls.push(['publish', source, metadata]); return true; });
	const { signal } = new AbortController();
	assert.equal(await recover(project, signal, () => undefined), true);
	assert.deepEqual([...missingSourceIds], [audio.id, bin.id, unrelated.id]);
	assert.deepEqual([...offlineLinkedSourceIds], [audio.id, bin.id]);
	assert.deepEqual(calls.splice(0), [
		['binding', project.id, audio], ['open', audio.storageKey], ['video', video],
	]);

	registryAvailable = true;
	assert.equal(await recover(project, signal, () => undefined), true);
	assert.deepEqual([...missingSourceIds], [bin.id, unrelated.id]);
	assert.deepEqual([...offlineLinkedSourceIds], [bin.id]);
	assert.deepEqual(calls, [
		['binding', project.id, audio], ['open', audio.storageKey], ['release', audio.storageKey],
		['publish', audio, { id: audio.storageKey }], ['evict-buffer', audio.id],
	]);
});

test('recovery releases its verified read before checking project authority again', async () => {
	const changed = new DOMException('Project changed', 'AbortError');
	const missingSourceIds = new Set([audio.id]);
	const offlineLinkedSourceIds = new Set([audio.id]);
	let current = true;
	let releases = 0;
	const recover = createOfflineTimelineSourceRecovery({
		state: { missingSourceIds }, offlineLinkedSourceIds, sourceBuffers: new Map(),
		activateVideoSource: () => null,
		store: {
			getLinkedAudioOriginalMetadata: () => ({ locatorId: 'original' }),
			getSourceMetadata: () => ({ id: audio.storageKey }),
			openSourceReadSession: async () => {
				current = false;
				return { release: () => { releases += 1; } };
			},
		},
	}, () => assert.fail('A late read cannot publish a provider'));
	await assert.rejects(recover(project, new AbortController().signal, () => { if (!current) throw changed; }), changed);
	assert.equal(releases, 1);
	assert.deepEqual([...missingSourceIds], [audio.id]);
	assert.deepEqual([...offlineLinkedSourceIds], [audio.id]);
});

test('overlapping recovery publishes one provider for a shared linked source', async () => {
	const missingSourceIds = new Set([audio.id]);
	const offlineLinkedSourceIds = new Set([audio.id]);
	const opened: Array<() => void> = [];
	let releases = 0, providers = 0;
	const recover = createOfflineTimelineSourceRecovery({
		state: { missingSourceIds }, offlineLinkedSourceIds, sourceBuffers: new Map(),
		activateVideoSource: () => null,
		store: {
			getLinkedAudioOriginalMetadata: () => ({ locatorId: 'original' }),
			getSourceMetadata: () => ({ id: audio.storageKey }),
			openSourceReadSession: () => new Promise(resolve => {
				opened.push(() => resolve({ release: () => { releases += 1; } }));
			}),
		},
	}, () => { providers += 1; return true; });
	const first = recover(project, new AbortController().signal, () => undefined);
	const second = recover(project, new AbortController().signal, () => undefined, new Set([audio.id]));
	await nextTurn();
	assert.equal(opened.length, 2);
	opened[1]!();
	assert.equal(await second, true);
	opened[0]!();
	assert.equal(await first, false);
	assert.equal(releases, 2);
	assert.equal(providers, 1);
});
