/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectStore } from '../src/common/editor/storage.js';
import { SourceRecordRepository, type SourceChunkRecord } from '../src/common/editor/storage/source-record-repository.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

for (const backend of ['memory', 'indexeddb', 'opfs'] as const) {
	test(`${backend} keeps an acknowledged PCM packet when its write signal aborts`, async (context) => {
		const cancellation = new AbortController();
		const abortAfterWrite = () => cancellation.abort(new Error('Withdraw the acknowledged write'));
		const store = createProjectStore({
			databaseName: `write-acknowledgement-${crypto.randomUUID()}`,
			indexedDB: backend === 'indexeddb' ? createInstrumentedIndexedDB() as unknown as IDBFactory : null,
			preferOpfs: backend === 'opfs',
			opfsRoot: backend === 'opfs' ? opfsRoot(abortAfterWrite) : null,
		});
		context.after(() => store.close());
		if (backend !== 'opfs') {
			const write = SourceRecordRepository.prototype.writeChunk;
			context.mock.method(SourceRecordRepository.prototype, 'writeChunk',
				async function (this: SourceRecordRepository, record: SourceChunkRecord) {
					await write.call(this, record);
					if (record.index === 0) abortAfterWrite();
				});
		}

		const writer = await store.beginSourceWrite('source', { sampleRate: 48_000, channelCount: 1, chunkFrames: 2 });
		try {
			await writer.write([Float32Array.of(0.25, -0.5)], { signal: cancellation.signal });
			assert.equal(cancellation.signal.aborted, true);
			assert.equal(writer.framesWritten, 2);
			// A new operation with the withdrawn signal never reaches storage.
			await assert.rejects(writer.write([Float32Array.of(0.75, 0.5)], { signal: cancellation.signal }),
				(error: unknown) => error === cancellation.signal.reason);
			await writer.write([Float32Array.of(-0, -0.25)]);
			const metadata = await writer.commit();
			assert.equal(metadata.storage, backend === 'opfs' ? 'opfs-pcm-v1' : 'indexeddb-chunks');
			assert.equal(metadata.chunkCount, 2);
			assert.equal(metadata.frameCount, 4);
			const samples: number[] = [];
			for await (const chunk of store.readSourceChunks('source')) samples.push(...chunk.channels[0]!);
			assert.deepEqual(samples, [0.25, -0.5, -0, -0.25]);
		} finally { await writer.abort(); }
	});
}

function opfsRoot(afterFirstBody: () => void): FileSystemDirectoryHandle {
	const files = new Map<string, Blob>();
	const directory = {
		async getFileHandle(path: string) {
			return {
				async createWritable() {
					const parts: BlobPart[] = [];
					return {
						async write(body: BlobPart) {
							parts.push(body);
							if (parts.length === 2) afterFirstBody();
						},
						async close() { files.set(path, new Blob(parts)); },
						async abort() { parts.length = 0; },
					};
				},
				async getFile() { return files.get(path); },
			};
		},
		async removeEntry(path: string) { files.delete(path); },
	};
	return { async getDirectoryHandle() { return directory; } } as unknown as FileSystemDirectoryHandle;
}
