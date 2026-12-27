/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	acquireVideoTimingIndex,
	mapVideoTimelineFrameToSource,
	registerVideoTimingIndex,
	registeredVideoTimingIndex,
	unregisterVideoTimingIndex,
	videoTimingRegistryToken,
} from '../src/common/editor/video-source-time.ts';
import { createVideoTimingAssetPublication, validateVideoTimingAssetBytes } from '../src/common/editor/video-timing-asset.ts';

const source = Object.freeze({
	id: 'lease-video',
	contentSha256: '11'.repeat(32),
});
const clip = Object.freeze({
	id: 'lease-clip',
	kind: 'video',
	sourceId: source.id,
	timelineStartFrame: 0,
	durationFrames: 1_000,
	sourceStartFrame: 0,
	sourceDurationFrames: 3,
	sourceInFrame: 0,
	sourceFrameCount: 3,
});

test('timing leases restore preview state and skip released overlapping registrations', () => {
	registerVideoTimingIndex(source, timing([0n, 100n, 300n], 500n));
	const first = acquireVideoTimingIndex(source, timing([0n, 250n, 400n], 600n));
	const second = acquireVideoTimingIndex(source, timing([0n, 50n, 200n], 400n));
	try {
		assert.equal(mappedSourceFrame(), 2);
		assert.equal(first.release(), false, 'an obscured lease cannot overwrite the current owner');
		assert.equal(mappedSourceFrame(), 2);
		assert.equal(second.release(), true);
		assert.equal(mappedSourceFrame(), 1.75, 'release skips the already-released predecessor');
	} finally {
		first.release();
		second.release();
		unregisterVideoTimingIndex(source);
	}
});

test('releasing obscured timing leases preserves both a live predecessor and the persistent fallback', () => {
	const fallback = timing([0n, 100n, 300n], 500n);
	const first = timing([0n, 250n, 400n], 600n);
	registerVideoTimingIndex(source, fallback);
	const bottom = acquireVideoTimingIndex(source, first);
	const middle = acquireVideoTimingIndex(source, timing([0n, 50n, 200n], 400n));
	const top = acquireVideoTimingIndex(source, timing([0n, 75n, 200n], 400n));
	try {
		assert.equal(middle.release(), false);
		assert.equal(top.release(), true);
		assert.equal(registeredVideoTimingIndex(source), first);
		const next = acquireVideoTimingIndex(source, timing([0n, 25n, 100n], 500n));
		try {
			assert.equal(bottom.release(), false);
			assert.equal(next.release(), true);
			assert.equal(registeredVideoTimingIndex(source), fallback);
		} finally { next.release(); }
	} finally {
		top.release();
		middle.release();
		bottom.release();
		unregisterVideoTimingIndex(source);
	}
});

test('a preview registration made during export survives the export lease release', () => {
	const lease = acquireVideoTimingIndex(source, timing([0n, 250n, 400n], 600n));
	try {
		registerVideoTimingIndex(source, timing([0n, 50n, 200n], 400n));
		assert.equal(lease.release(), false);
		assert.equal(mappedSourceFrame(), 2);
	} finally {
		lease.release();
		unregisterVideoTimingIndex(source);
	}
});

test('the registry identity changes only when the active timing authority changes', () => {
	unregisterVideoTimingIndex(source);
	const initial = videoTimingRegistryToken();
	registerVideoTimingIndex(source, timing([0n, 100n, 300n], 500n));
	const registered = videoTimingRegistryToken();
	assert.notEqual(registered, initial);
	assert.equal(videoTimingRegistryToken(), registered, 'reads preserve the identity');
	const first = acquireVideoTimingIndex(source, timing([0n, 250n, 400n], 600n));
	const firstOwned = videoTimingRegistryToken();
	assert.notEqual(firstOwned, registered);
	const second = acquireVideoTimingIndex(source, timing([0n, 50n, 200n], 400n));
	const secondOwned = videoTimingRegistryToken();
	assert.notEqual(secondOwned, firstOwned);
	assert.equal(first.release(), false);
	assert.equal(videoTimingRegistryToken(), secondOwned, 'an obscured release changes no active authority');
	assert.equal(second.release(), true);
	const restored = videoTimingRegistryToken();
	assert.notEqual(restored, secondOwned);
	assert.equal(second.release(), false);
	assert.equal(videoTimingRegistryToken(), restored, 'a repeated release is a no-op');
	unregisterVideoTimingIndex(source);
	const removed = videoTimingRegistryToken();
	assert.notEqual(removed, restored);
	unregisterVideoTimingIndex(source);
	assert.equal(videoTimingRegistryToken(), removed, 'a missing unregister is a no-op');
});

test('sharing the visible timing object keeps memoized preview state current', () => {
	const index = timing([0n, 100n, 300n], 500n);
	registerVideoTimingIndex(source, index);
	const current = videoTimingRegistryToken();
	const lease = acquireVideoTimingIndex(source, index);
	try {
		assert.equal(videoTimingRegistryToken(), current);
		assert.equal(lease.release(), true);
		assert.equal(videoTimingRegistryToken(), current);
		registerVideoTimingIndex(source, index);
		assert.equal(videoTimingRegistryToken(), current);
		assert.equal(registeredVideoTimingIndex(source), index);
	} finally {
		lease.release();
		unregisterVideoTimingIndex(source);
	}
});

test('retiring a source ID preserves timing for a longer ID that starts the same way', () => {
	const earlier = { ...source, contentSha256: '22'.repeat(32) };
	const sibling = { ...source, id: `${source.id}:alternate` };
	const index = timing([0n, 50n, 200n], 400n);
	registerVideoTimingIndex(source, index);
	registerVideoTimingIndex(earlier, index);
	const otherLease = acquireVideoTimingIndex(sibling, index);
	try {
		unregisterVideoTimingIndex(source.id);
		assert.equal(registeredVideoTimingIndex(source), undefined);
		assert.equal(registeredVideoTimingIndex(earlier), undefined);
		assert.equal(registeredVideoTimingIndex(sibling), index);
		assert.equal(otherLease.release(), true);
	} finally {
		otherLease.release();
		unregisterVideoTimingIndex(source);
		unregisterVideoTimingIndex(earlier);
		unregisterVideoTimingIndex(sibling);
	}
});

test('a timing lease for a re-probed snapshot keeps the older snapshot on its own index', () => {
	const earlier = createVideoTimingAssetPublication(source.contentSha256, {
		timescale: 1_000, presentationTicks: [0n, 100n, 300n], finalFrameDurationTicks: 200n,
	});
	const revised = createVideoTimingAssetPublication(source.contentSha256, {
		timescale: 1_000, presentationTicks: [0n, 50n, 200n], finalFrameDurationTicks: 100n,
	});
	const earlierSource = { ...source, timingAsset: earlier.reference };
	const revisedSource = { ...source, timingAsset: revised.reference };
	const earlierIndex = validateVideoTimingAssetBytes(earlier.reference, earlier.bytes);
	const revisedIndex = validateVideoTimingAssetBytes(revised.reference, revised.bytes);
	registerVideoTimingIndex(earlierSource, earlierIndex);
	const lease = acquireVideoTimingIndex(revisedSource, revisedIndex);
	try {
		assert.equal(registeredVideoTimingIndex(earlierSource), earlierIndex);
		assert.equal(registeredVideoTimingIndex(revisedSource), revisedIndex);
		assert.equal(lease.release(), true);
		assert.equal(registeredVideoTimingIndex(revisedSource), undefined);
		assert.equal(registeredVideoTimingIndex(earlierSource), earlierIndex);
	} finally {
		lease.release();
		unregisterVideoTimingIndex(source.id);
	}
});

function mappedSourceFrame(): number {
	return mapVideoTimelineFrameToSource(clip, 500, { source }).sourceFrame;
}

function timing(
	presentationTicks: readonly bigint[],
	endTicks: bigint,
) {
	return Object.freeze({
		encoding: 'soundscaper-video-timing-v1',
		timescale: 1_000,
		frameCount: presentationTicks.length,
		presentationTicks: Object.freeze([...presentationTicks]),
		finalFrameDurationTicks: endTicks - presentationTicks.at(-1)!,
		endTicks,
	});
}
