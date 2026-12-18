/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createStreamingZipArchive } from '../src/common/editor/controller/export/temporary-export.ts';
import { recoverAbandonedTemporaryExports } from '../src/common/editor/storage/temporary-export-recovery.ts';
import { deferred, remainsPending } from './helpers/async-test-control.ts';

test('cancelling a finishing ZIP keeps its temporary file owned until the OPFS writer closes', async t => {
	const enteredClose = deferred<void>();
	const finishClose = deferred<void>();
	const cleanup = { removes: 0, present: false, writerOpen: false, prematureRemoves: 0 };
	const handle = {
		createWritable() {
			cleanup.writerOpen = true;
			return {
				async write() {},
				async close() { enteredClose.resolve(); await finishClose.promise; cleanup.writerOpen = false; },
				async abort() { if (cleanup.writerOpen) throw new DOMException('Writer closing.', 'InvalidStateError'); },
			};
		},
		getFile: async () => new Blob([Uint8Array.of(1)]),
	};
	const directory = {
		getFileHandle() { cleanup.present = true; return handle; },
		async removeEntry() {
			cleanup.removes += 1;
			if (cleanup.writerOpen) {
				cleanup.prematureRemoves += 1;
				throw new DOMException('The writer still owns this file.', 'NoModificationAllowedError');
			}
			cleanup.present = false;
		},
	};
	const old = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
	Object.defineProperty(globalThis, 'navigator', { configurable: true,
		value: { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => directory }) } } });
	t.after(() => {
		if (old) Object.defineProperty(globalThis, 'navigator', old);
		else Reflect.deleteProperty(globalThis, 'navigator');
	});
	const archive = await createStreamingZipArchive('stems.zip', 0, {
		stemArchiveClosed: 'archive closed', temporaryExportClosed: 'export closed', largeStemsStorageRequired: 'file staging required',
	});
	await archive.add('voice.wav', Uint8Array.of(7, 8));
	const finished = assert.rejects(archive.finish(), /archive closed/u);
	await enteredClose.promise;
	const cancelling = archive.abort();
	const waitedForClose = await remainsPending(cancelling);
	finishClose.resolve();
	await Promise.all([finished, cancelling]);
	assert.deepEqual({ waitedForClose, ...cleanup },
		{ waitedForClose: true, removes: 1, present: false, writerOpen: false, prematureRemoves: 0 });
});

test('recovery retains a recently staged browser download even after its export lease ends', async t => {
	const now = Date.now();
	const files = new Map([
		['download-recent.zip', now - 60_000],
		['download-expired.zip', now - 48 * 60 * 60 * 1000],
		['unfinished.zip', now - 60_000],
	]);
	const directory = {
		async *entries() {
			for (const [name, lastModified] of files) yield [name, { kind: 'file', getFile: async () => ({ lastModified }) }];
		},
		async removeEntry(name: string) { files.delete(name); },
	};
	t.mock.getter(globalThis, 'navigator', () => ({
		locks: { request: async (_name: string, _options: unknown, callback: (lock: object) => Promise<void>) => callback({}) },
		storage: { getDirectory: async () => ({ getDirectoryHandle: async () => directory }) },
	}) as unknown as Navigator);
	assert.equal(await recoverAbandonedTemporaryExports(), now - 60_000 + 24 * 60 * 60 * 1000);
	assert.deepEqual([...files.keys()], ['download-recent.zip']);
});
