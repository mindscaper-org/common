/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { stageAudacityImportInPool } from '../src/common/editor/aup4-worker-import-storage.ts';

type ImportPool = Parameters<typeof stageAudacityImportInPool>[0];

const path = '/project-test.aup4';
const bytes = new Uint8Array(4096);
const file = new Blob([bytes]);
const context = { checkCancelled() {}, progress() {} };

test('a writable Audacity pool receives the selected bytes and stays the active backend', async () => {
	const events: string[] = [];
	const pool: ImportPool = {
		unlink(name) { assert.equal(name, path); events.push('unlink'); return false; },
		async importDb(name, read) {
			assert.equal(name, path);
			assert.deepEqual(await read(), bytes);
			assert.equal(await read(), undefined);
			events.push('import');
			return bytes.length;
		},
	};
	assert.equal(await stageAudacityImportInPool(pool, path, file, 1, context), true);
	assert.deepEqual(events, ['unlink', 'import']);
});

test('an Audacity pool write failure permits bounded memory fallback after removing the partial copy', async () => {
	const events: string[] = [];
	const pool: ImportPool = {
		unlink() { events.push('unlink'); return false; },
		async importDb(_name, read) {
			await read();
			events.push('write refused');
			throw new DOMException('Temporary file is full', 'QuotaExceededError');
		},
	};
	assert.equal(await stageAudacityImportInPool(pool, path, file, file.size, context), false);
	assert.deepEqual(events, ['unlink', 'write refused', 'unlink']);
	await assert.rejects(stageAudacityImportInPool(pool, path, file, file.size - 1, context), { code: 'PROJECT_TOO_LARGE' });
});

test('an Audacity input failure retains its cause even when staging cleanup inside the pool masks it', async () => {
	const failure = new DOMException('The selected file is no longer readable', 'NotReadableError');
	const source = { size: file.size, slice: () => ({ arrayBuffer: async (): Promise<ArrayBuffer> => { throw failure; } }) };
	let attempted = false;
	const pool: ImportPool = {
		unlink: () => false,
		async importDb(_name, read) {
			attempted = true;
			await read().catch(() => { throw new Error('Pool rollback failed'); });
			return assert.fail('The selected-file read should have failed');
		},
	};
	await assert.rejects(stageAudacityImportInPool(pool, path, source, source.size, context), (error: unknown) => error === failure);
	await assert.rejects(stageAudacityImportInPool(pool, path, source, source.size - 1, context), (error: unknown) => error === failure);
	attempted = false;
	const stuckPool: ImportPool = { ...pool, unlink() { if (attempted) throw new Error('Partial copy still exists'); return false; } };
	await assert.rejects(stageAudacityImportInPool(stuckPool, path, source, source.size, context), (error: unknown) => error === failure);
});

test('Audacity cancellation and an unreleased partial copy prevent an in-memory retry', async () => {
	const abort = new DOMException('Open cancelled', 'AbortError');
	const refusingPool: ImportPool = { unlink: () => false, async importDb() { throw abort; } };
	await assert.rejects(stageAudacityImportInPool(refusingPool, path, file, file.size, context), (error: unknown) => error === abort);
	const storageError = new DOMException('OPFS write refused', 'QuotaExceededError');
	let cancelled = false;
	const interruptedPool: ImportPool = { unlink: () => false, async importDb() { cancelled = true; throw storageError; } };
	await assert.rejects(stageAudacityImportInPool(interruptedPool, path, file, file.size, {
		...context, checkCancelled() { if (cancelled) throw abort; },
	}), (error: unknown) => error === abort);
	let attempted = false;
	const stuckPool: ImportPool = {
		unlink() { if (attempted) throw new Error('Unable to unlink partial copy'); return false; },
		async importDb() { attempted = true; throw storageError; },
	};
	await assert.rejects(stageAudacityImportInPool(stuckPool, path, file, file.size, context), (error: unknown) => error === storageError);
});
