/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createVideoVisualDerivativePublisher } from '../src/common/editor/controller/document/internal/video-visual-derivatives.ts';
import { loadStoredVideoVisualDerivatives } from '../src/common/editor/controller/document/internal/video-visual-derivative-load.ts';
import { videoVisualMediaIdentity } from '../src/common/editor/controller/document/internal/video-visual-media-sync.ts';
import type { ProjectVisualSource, VideoVisualRecord } from '../src/common/editor/controller/document/project-visual-types.ts';

function fixture() {
	const source: ProjectVisualSource = { id: 'video', kind: 'video', storageKey: 'video', contentSha256: 'a'.repeat(64) };
	const sources: ProjectVisualSource[] = [source];
	const records = new Map<string, Readonly<VideoVisualRecord>>([[source.id, {
		mediaIdentity: videoVisualMediaIdentity(source),
		visual: Object.freeze({ mediaUrl: 'blob:original', posterUrl: null, thumbnails: [] }),
		objectUrls: ['blob:original'], linkedPlaybackLease: null,
	}]]);
	const revoked: string[] = [];
	let allocated = 0;
	const publish = createVideoVisualDerivativePublisher(id => sources.find(candidate => candidate.id === id) ?? null, records, {
		createObjectURL: () => `blob:preview-${++allocated}`,
		revokeObjectURL: url => { revoked.push(url); },
	});
	return { source, sources, records, revoked, publish, allocations: () => allocated };
}

test('incremental derivatives preserve the decoder URL and publish immutable sorted filmstrips', () => {
	const { source, records, publish } = fixture();
	const original = records.get(source.id)!;
	assert.equal(publish(source, { type: 'poster', blob: new Blob(['poster']) }), true);
	assert.equal(publish(source, { type: 'thumbnail', timestamp: 5, blob: new Blob(['five']) }), true);
	const first = records.get(source.id)!;
	assert.equal(publish(source, { type: 'thumbnail', timestamp: 0, blob: new Blob(['zero']) }), true);
	const current = records.get(source.id)!;
	assert.equal(current.visual.mediaUrl, 'blob:original');
	assert.equal(current.visual.posterUrl, 'blob:preview-1');
	assert.deepEqual(current.visual.thumbnails.map(frame => frame.timestampSeconds), [0, 5]);
	assert.equal(first.visual.thumbnails.length, 1);
	assert.equal(original.visual.thumbnails.length, 0);
	assert.equal(current.objectUrls.length, 4, 'All live URLs must remain owned for teardown.');
});

test('publishing a live thumbnail searches the existing filmstrip by timestamp', () => {
	const { source, records, publish, revoked } = fixture();
	const blob = new Blob(['preview']);
	for (let timestamp = 1; timestamp <= 200; timestamp++) {
		assert.equal(publish(source, { type: 'thumbnail', timestamp, blob }), true);
	}
	const record = records.get(source.id)!;
	let timestampReads = 0;
	const previous = Object.freeze(record.visual.thumbnails.map(frame => Object.freeze({
		...frame,
		get timestampSeconds() { timestampReads++; return frame.timestampSeconds; },
	})));
	records.set(source.id, { ...record, visual: { ...record.visual, thumbnails: previous } });
	assert.equal(publish(source, { type: 'thumbnail', timestamp: 0, blob }), true);
	assert.equal(publish(source, { type: 'thumbnail', timestamp: 100.5, blob }), true);
	assert.equal(publish(source, { type: 'thumbnail', timestamp: 100, blob }), true);
	const { thumbnails } = records.get(source.id)!.visual;
	assert.ok(timestampReads <= 30, `Read ${timestampReads} timestamps across three updates.`);
	assert.equal(previous.length, 200);
	assert.equal(thumbnails.length, 202);
	assert.deepEqual(thumbnails.slice(99, 104).map(frame => frame.timestampSeconds), [99, 100, 100.5, 101, 102]);
	assert.deepEqual(revoked, ['blob:preview-100']);
});

test('replaced previews release only their own URLs and preserve a borrowed poster', () => {
	const { source, records, publish, revoked } = fixture();
	publish(source, { type: 'thumbnail', timestamp: 0, blob: new Blob(['first']) });
	publish(source, { type: 'poster', blob: new Blob(['poster']) });
	assert.deepEqual(revoked, [], 'The thumbnail backing the first poster is still in use.');
	publish(source, { type: 'thumbnail', timestamp: 0, blob: new Blob(['replacement']) });
	assert.deepEqual(revoked, ['blob:preview-1']);
	assert.equal(records.get(source.id)?.visual.posterUrl, 'blob:preview-2');
	publish(source, { type: 'poster', blob: new Blob(['new poster']) });
	assert.deepEqual(revoked, ['blob:preview-1', 'blob:preview-2']);
	assert.deepEqual(records.get(source.id)?.objectUrls, ['blob:original', 'blob:preview-3', 'blob:preview-4']);
});

test('retired and replaced sources refuse late pixels without allocating URLs', () => {
	for (const change of ['remove', 'replace', 'revoke'] as const) {
		const { source, sources, records, publish, allocations } = fixture();
		if (change === 'remove') sources.length = 0;
		else if (change === 'replace') sources[0] = { ...source, contentSha256: 'b'.repeat(64) };
		else records.clear();
		assert.equal(publish(source, { type: 'thumbnail', blob: new Blob(['late']) }), false);
		assert.equal(allocations(), 0);
	}
});

test('a video derivative cannot attach to an audio source sharing the original identity', () => {
	const { source, sources, records, publish, allocations, revoked } = fixture();
	const original = records.get(source.id);
	sources[0] = { ...source, kind: 'audio' };
	assert.equal(publish(source, { type: 'poster', blob: new Blob(['old picture']) }), false);
	assert.equal(allocations(), 0);
	assert.equal(records.get(source.id), original);
	assert.deepEqual(revoked, []);
});

test('a derivative releases its URL when allocation retires its preview record', () => {
	const { source, records, sources } = fixture();
	const revoked: string[] = [];
	const publish = createVideoVisualDerivativePublisher(id => sources.find(candidate => candidate.id === id) ?? null, records, {
		createObjectURL() { records.delete(source.id); return 'blob:late'; },
		revokeObjectURL(url) { revoked.push(url); },
	});
	assert.equal(publish(source, { type: 'poster', blob: new Blob(['late']) }), false);
	assert.equal(records.has(source.id), false);
	assert.deepEqual(revoked, ['blob:late']);
});

test('a derivative releases its URL when allocation exposes a changed original', () => {
	const { source, records, sources } = fixture();
	const revoked: string[] = [];
	const publish = createVideoVisualDerivativePublisher(id => sources.find(candidate => candidate.id === id) ?? null, records, {
		createObjectURL() { sources[0] = { ...source, storageKey: 'replacement' }; return 'blob:late'; },
		revokeObjectURL(url) { revoked.push(url); },
	});
	assert.equal(publish(source, { type: 'poster', blob: new Blob(['late']) }), false);
	assert.equal(records.get(source.id)?.visual.posterUrl, null);
	assert.deepEqual(revoked, ['blob:late']);
});

test('playback loads only cached derivative types it can render', async () => {
	const source: ProjectVisualSource = { id: 'camera', kind: 'video' };
	const ownedUrls: string[] = [];
	const reads: string[] = [];
	const poster = new Blob(['poster']);
	const visual = await loadStoredVideoVisualDerivatives({
		source, projectId: 'project', linkedBinding: null, ownedUrls,
		isCurrent: () => true,
		store: {
			loadMediaAsset: async () => null,
			listVideoDerivatives: async () => [{ type: 'contact-sheet-tile' }, { type: 'poster' }],
			async loadVideoDerivative(_sourceId, derivative) {
				reads.push(derivative.type);
				if (derivative.type !== 'poster') throw new Error('The unrelated cached body has expired.');
				return poster;
			},
		},
		url: { createObjectURL: () => 'blob:poster', revokeObjectURL() {} },
	});
	assert.deepEqual(reads, ['poster']);
	assert.deepEqual(visual, { posterUrl: 'blob:poster', thumbnails: [] });
	assert.deepEqual(ownedUrls, ['blob:poster']);
});

test('stored preview only reads as many posters as it needs to display one', async () => {
	const source: ProjectVisualSource = { id: 'camera', kind: 'video' };
	const ownedUrls: string[] = [], posterReads: number[] = [];
	const bodiesByUrl = new Map<string, Blob>();
	const visual = await loadStoredVideoVisualDerivatives({
		source, projectId: 'project', linkedBinding: null, ownedUrls,
		isCurrent: () => true,
		store: {
			loadMediaAsset: async () => null,
			listVideoDerivatives: async () => [
				{ type: 'poster', timestamp: 0 },
				{ type: 'thumbnail', timestamp: 3 },
				{ type: 'poster', timestamp: 2 },
				{ type: 'thumbnail', timestamp: 1 },
				{ type: 'poster', timestamp: 4 },
			],
			async loadVideoDerivative(_sourceId, derivative) {
				const timestamp = derivative.timestamp ?? 0;
				if (derivative.type === 'poster') posterReads.push(timestamp);
				return timestamp === 4 ? null : new Blob([String(timestamp)]);
			},
		},
		url: { createObjectURL(blob) {
			const objectUrl = `blob:${ownedUrls.length}`;
			bodiesByUrl.set(objectUrl, blob);
			return objectUrl;
		}, revokeObjectURL() {} },
	});
	assert.deepEqual(posterReads, [4, 2]);
	assert.equal(ownedUrls.length, 3);
	assert.ok(visual?.posterUrl);
	assert.equal(await bodiesByUrl.get(visual.posterUrl)?.text(), '2');
	assert.deepEqual(visual.thumbnails.map(({ timestampSeconds }) => timestampSeconds), [1, 3]);
});

test('stored filmstrip reads the first available thumbnail for each timestamp', async () => {
	const source: ProjectVisualSource = { id: 'camera', kind: 'video' };
	const ownedUrls: string[] = [], reads: string[] = [];
	const bodiesByUrl = new Map<string, Blob>();
	const visual = await loadStoredVideoVisualDerivatives({
		source, projectId: 'project', linkedBinding: null, ownedUrls,
		isCurrent: () => true,
		store: {
			loadMediaAsset: async () => null,
			listVideoDerivatives: async () => [
				{ type: 'thumbnail', timestamp: 1, width: 80, label: 'missing' },
				{ type: 'thumbnail', timestamp: 1, width: 160, label: 'first available' },
				{ type: 'thumbnail', timestamp: 1, width: 320, label: 'unused variant' },
				{ type: 'thumbnail', timestamp: 3, width: 100, label: 'another frame' },
			],
			async loadVideoDerivative(_sourceId, derivative) {
				const label = String(derivative.label);
				reads.push(label);
				return label === 'missing' ? null : new Blob([label]);
			},
		},
		url: { createObjectURL(blob) {
			const objectUrl = `blob:${ownedUrls.length}`;
			bodiesByUrl.set(objectUrl, blob);
			return objectUrl;
		}, revokeObjectURL() {} },
	});
	assert.deepEqual(reads, ['missing', 'first available', 'another frame']);
	assert.equal(ownedUrls.length, 2);
	assert.deepEqual(visual?.thumbnails.map(({ timestampSeconds, width }) => [timestampSeconds, width]), [[1, 160], [3, 100]]);
	assert.equal(await bodiesByUrl.get(visual!.thumbnails[0]!.url)?.text(), 'first available');
});
