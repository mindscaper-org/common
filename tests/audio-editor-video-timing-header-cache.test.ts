/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createVideoTimingDemuxReader } from '../src/common/editor/video-timing-demux-reader.ts';
import { registerVideoTimingReadAuthority, videoTimingHeaderCache } from '../src/common/editor/video-timing-header-cache.ts';
import { createFixtureBytes } from './helpers/generated-fixture-arrays.ts';

test('a timing cache hit spanning two pages requires both extents and owns its output', () => {
	const bytes = createFixtureBytes(128, (index) => index);
	const cache = videoTimingHeaderCache(new Blob([bytes]));
	assert.ok(cache);
	cache.remember(0, 64, 0, bytes);
	cache.remember(64, 1, 64, bytes.subarray(64, 65));
	assert.equal(cache.read(62, 4), null);
	cache.remember(64, 64, 64, bytes.subarray(64));
	const span = cache.read(62, 4);
	assert.deepEqual(span, Uint8Array.of(62, 63, 64, 65));
	assert.ok(span);
	span.fill(0);
	assert.deepEqual(cache.read(62, 4), Uint8Array.of(62, 63, 64, 65));
});

test('a large uncacheable video read preserves another source’s cached headers', async () => {
	const bytes = createFixtureBytes(192, (index) => index);
	const hot = videoTimingHeaderCache(new Blob([bytes]));
	assert.ok(hot);
	hot.remember(0, 4, 0, bytes);
	for (let index = 0; index < 3; index += 1) {
		const active = videoTimingHeaderCache(new Blob([bytes]));
		assert.ok(active);
		active.remember(0, 4, 0, bytes);
	}
	const scanner = createVideoTimingDemuxReader(new Blob([bytes]));
	assert.deepEqual(await scanner.read(0, 128), bytes.slice(0, 128));
	assert.deepEqual(hot.read(0, 4), Uint8Array.of(0, 1, 2, 3));
});

test('a budget-limited cross-page read preserves a complete cached timing page', async () => {
	const bytes = createFixtureBytes(192, (index) => index);
	const blob = new Blob([bytes]);
	const physicalReads: [number | undefined, number | undefined][] = [];
	let readable = true;
	Object.defineProperty(blob, 'slice', {
		value(start?: number, end?: number): Blob {
			physicalReads.push([start, end]);
			return Blob.prototype.slice.call(blob, start, end);
		},
	});
	registerVideoTimingReadAuthority(blob, () => {
		if (!readable) throw new DOMException('The source has retired.', 'AbortError');
	});
	const broad = createVideoTimingDemuxReader(blob);
	assert.deepEqual(await broad.read(64, 8), bytes.slice(64, 72));
	const tight = createVideoTimingDemuxReader(blob, { maximumTotalBytes: 64 });
	assert.deepEqual(await tight.read(63, 2), bytes.slice(63, 65));
	assert.deepEqual(physicalReads, [[64, 192], [63, 65]]);
	const later = createVideoTimingDemuxReader(blob, { maximumTotalBytes: 2 });
	const cached = await later.read(80, 1);
	assert.deepEqual(cached, Uint8Array.of(80));
	cached[0] = 9;
	assert.deepEqual(await later.read(80, 1), Uint8Array.of(80));
	assert.deepEqual(physicalReads, [[64, 192], [63, 65]]);
	readable = false;
	await assert.rejects(broad.read(80, 1), { name: 'AbortError' });
});
