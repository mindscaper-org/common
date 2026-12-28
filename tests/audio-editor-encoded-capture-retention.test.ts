/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { FRAMESCAPER_PROJECT_RUNTIME_PROFILE } from '../src/framescaper/editor-project-runtime-profile.ts';
import { createFramescaperProjectStore } from '../src/framescaper/editor-project-store.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

for (const durable of [false, true]) {
	for (const opfs of [false, true]) {
		test(`temporary cleanup preserves late ${durable ? 'IndexedDB' : 'memory'} ${opfs ? 'OPFS' : 'fallback'} capture`, async () => {
			const directory = opfs ? captureDirectory() : undefined;
			const store = createFramescaperProjectStore(FRAMESCAPER_PROJECT_RUNTIME_PROFILE, {
				indexedDB: durable ? createInstrumentedIndexedDB() as unknown as IDBFactory : null,
				memoryFallback: !durable, preferOpfs: opfs, opfsRoot: directory?.root,
			});
			const spools = store.encodedCaptureSpoolRepository;
			const chunks = store.encodedCaptureChunkRepository;
			assert.ok(spools);
			assert.ok(chunks);
			const snapshot = spools.retainedMediaChunkTokens.bind(spools);
			let spool: Awaited<ReturnType<typeof appendCapture>> | undefined;
			spools.retainedMediaChunkTokens = async () => {
				const tokens = await snapshot();
				spool = await appendCapture(spools, `case-${String(durable)}-${String(opfs)}`);
				assert.equal(tokens.has(spool.spoolToken), false);
				return tokens;
			};
			try {
				await store.cleanupTemporaryAssets({ maximumAgeMs: -5_000 });
				assert.ok(spool);
				assert.equal(await chunks.backend(spool.spoolToken), opfs ? 'opfs' : 'chunk-fallback');
				await assertCaptureBytes(spools, spool);
				assert.equal(directory?.files.has('framescaper-capture-orphan.blob') ?? false, false);
			} finally { await store.close(); }
		});
	}
}

test('temporary cleanup preserves an OPFS body while its append is still committing', async () => {
	const written = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const directory = captureDirectory({
		async afterWrite() {
			written.resolve();
			await resume.promise;
		},
	});
	const store = createFramescaperProjectStore(FRAMESCAPER_PROJECT_RUNTIME_PROFILE, {
		indexedDB: createInstrumentedIndexedDB() as unknown as IDBFactory, preferOpfs: true, opfsRoot: directory.root,
	});
	const spools = store.encodedCaptureSpoolRepository;
	assert.ok(spools);
	const snapshot = spools.retainedMediaChunkTokens.bind(spools);
	let append: ReturnType<typeof appendCapture> | undefined;
	spools.retainedMediaChunkTokens = async () => {
		const tokens = await snapshot();
		append = appendCapture(spools, 'in-flight');
		void append.catch(() => undefined);
		await written.promise;
		return tokens;
	};
	try {
		await store.cleanupTemporaryAssets({ maximumAgeMs: -5_000 });
		assert.equal(directory.files.size, 1, 'only the unrelated orphan should be deleted');
		resume.resolve();
		const spool = await append;
		assert.ok(spool);
		await assertCaptureBytes(spools, spool);
	} finally {
		resume.resolve();
		await append?.catch(() => undefined);
		await store.close();
	}
});

test('reading an acknowledged OPFS prefix never opens the next still-reserved chunk', async () => {
	const creating = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const confirmation = Promise.withResolvers<void>();
	const stopped = new Error('Second chunk stopped before file creation.');
	const directory = captureDirectory({
		async beforeCreate(path) {
			if (!path.startsWith('framescaper-capture-display-source-1-')) return;
			creating.resolve();
			await resume.promise;
			throw stopped;
		},
	});
	const store = createFramescaperProjectStore(FRAMESCAPER_PROJECT_RUNTIME_PROFILE, {
		indexedDB: createInstrumentedIndexedDB() as unknown as IDBFactory, preferOpfs: true, opfsRoot: directory.root,
	});
	const spools = store.encodedCaptureSpoolRepository;
	assert.ok(spools);
	const spool = await appendCapture(spools, 'bounded-prefix');
	const reader = spools.read(spool);
	let append: ReturnType<CaptureSpools['append']> | undefined;
	try {
		const first = await reader.next();
		assert.equal(first.done, false);
		const load = spools.load.bind(spools);
		spools.load = (projectId, spoolId) => {
			confirmation.resolve();
			return load(projectId, spoolId);
		};
		append = spools.append(spool, {
			sequence: 1, ptsMicroseconds: 1_000, durationMicroseconds: 1_000,
			payload: new Blob([Uint8Array.of(42)]),
		});
		void append.catch(() => undefined);
		await Promise.race([creating.promise, append]);
		const finished = reader.next();
		await Promise.race([confirmation.promise, finished]);
		resume.resolve();
		await assert.rejects(append, error => error === stopped);
		assert.equal((await finished).done, true);
	} finally {
		resume.resolve();
		await append?.catch(() => undefined);
		await reader.return(undefined);
		await store.close();
	}
});

type CaptureSpools = NonNullable<ReturnType<typeof createFramescaperProjectStore>['encodedCaptureSpoolRepository']>;

async function appendCapture(spools: CaptureSpools, projectId: string) {
	const created = await spools.create({
		projectId, sessionId: 'capture-session', streamId: 'display-stream',
		spoolId: 'late-spool', sourceId: 'display-source', mimeType: 'video/webm',
	});
	const { spool } = await spools.append(created, {
		sequence: 0, ptsMicroseconds: 0, durationMicroseconds: 1_000,
		payload: new Blob([Uint8Array.of(17, 19)]),
	});
	const { packetCount, chunkCount, byteLength, firstPtsMicroseconds, lastPtsEndMicroseconds } = spool;
	return spools.reconcileAppend(spool, {
		packetCount, chunkCount, byteLength, firstPtsMicroseconds, lastPtsEndMicroseconds,
	});
}

async function assertCaptureBytes(spools: CaptureSpools, spool: Awaited<ReturnType<typeof appendCapture>>): Promise<void> {
	const reopened = await spools.load(spool.projectId, spool.spoolId);
	assert.ok(reopened);
	assert.equal(reopened.byteLength, 2);
	const bytes: number[] = [];
	for await (const { payload } of spools.read(reopened)) bytes.push(...new Uint8Array(await payload.arrayBuffer()));
	assert.deepEqual(bytes, [17, 19]);
}

function captureDirectory({ beforeCreate, afterWrite }: Readonly<{
	beforeCreate?: (path: string) => Promise<void>;
	afterWrite?: () => Promise<void>;
}> = {}) {
	const files = new Map<string, File>([['framescaper-capture-orphan.blob', new File(['stale'], 'orphan', { lastModified: 1 })]]);
	const directory = {
		async getDirectoryHandle() { return directory; },
		async getFileHandle(path: string, options?: { create?: boolean }) {
			if (!files.has(path) && !options?.create) throw new DOMException('Missing file', 'NotFoundError');
			if (!files.has(path)) {
				await beforeCreate?.(path);
				files.set(path, new File([], path));
			}
			return {
				async createWritable() {
					const chunks: BlobPart[] = [];
					return {
						async write(chunk: BlobPart) { chunks.push(chunk); },
						async close() {
							files.set(path, new File(chunks, path));
							await afterWrite?.();
						},
						async abort() { chunks.length = 0; },
					};
				},
				async getFile() { return files.get(path)!; },
			};
		},
		async removeEntry(path: string) {
			if (!files.delete(path)) throw new DOMException('Missing file', 'NotFoundError');
		},
		async *entries() {
			for (const path of files.keys()) yield [path, { kind: 'file' }];
		},
	};
	return { files, root: directory as unknown as FileSystemDirectoryHandle };
}
