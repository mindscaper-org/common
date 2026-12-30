/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { byteViewOf, dataViewOf } from '../src/common/foundation/data-view.ts';

test('the data view keeps a sliced input’s bounds and aliases the underlying bytes', () => {
	const bytes = new Uint8Array([0x99, 0x12, 0x34, 0x88]);
	const view: DataView<ArrayBuffer> = dataViewOf(bytes.subarray(1, 3));
	assert.equal(view.buffer, bytes.buffer);
	assert.equal(view.byteOffset, 1);
	assert.equal(view.byteLength, 2);
	assert.equal(view.getUint16(0), 0x1234);
	view.setUint8(1, 0x56);
	assert.deepEqual([...bytes], [0x99, 0x12, 0x56, 0x88]);
	assert.throws(() => view.getUint16(1), RangeError);
});

test('empty and shared views retain their exact buffer and offset', () => {
	const buffer = new SharedArrayBuffer(8);
	const view: DataView<SharedArrayBuffer> = dataViewOf(new DataView(buffer, 3, 0));
	assert.equal(view.buffer, buffer);
	assert.equal(view.byteOffset, 3);
	assert.equal(view.byteLength, 0);
	assert.throws(() => view.getUint8(0), RangeError);
});

test('a byte view aliases exactly the bytes in a sliced input', () => {
	const storage = Uint8Array.of(0x99, 0x12, 0x34, 0x88);
	const bytes: Uint8Array<ArrayBuffer> = byteViewOf(storage.subarray(1, 3));
	assert.equal(bytes.buffer, storage.buffer);
	assert.equal(bytes.byteOffset, 1);
	assert.deepEqual([...bytes], [0x12, 0x34]);
	bytes[1] = 0x56;
	assert.deepEqual([...storage], [0x99, 0x12, 0x56, 0x88]);
});

test('byte views use byte lengths for wide arrays and preserve empty shared windows', () => {
	const shared = new SharedArrayBuffer(8);
	const word = new Uint16Array(shared, 2, 1);
	const bytes: Uint8Array<SharedArrayBuffer> = byteViewOf(word);
	assert.equal(bytes.buffer, shared);
	assert.equal(bytes.byteOffset, 2);
	assert.equal(bytes.length, 2);
	bytes.set([0x12, 0x34]);
	assert.equal(new DataView(shared).getUint16(2), 0x1234);
	const empty = byteViewOf(new DataView(shared, 5, 0));
	assert.equal(empty.byteOffset, 5);
	assert.equal(empty.length, 0);
});
