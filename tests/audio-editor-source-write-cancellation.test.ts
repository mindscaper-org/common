/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { StorageRecord } from '../src/common/editor/storage/media-records.ts';
import { SourceRepository } from '../src/common/editor/storage/source-repository.ts';
import { SourceWriteLifecycleCoordinator } from '../src/common/editor/storage/source-write-lifecycle.ts';
import { sourceMetadata, sourceWriterFixture, type FixtureHooks } from './helpers/source-writer-fixture.ts';

test('source maintenance can retry the same admission after staged body cleanup fails', async () => {
	const failure = new Error('Temporary cleanup failure.');
	let attempts = 0;
	const fixture = sourceWriterFixture({ onDeleteChunks() { if (++attempts === 1) throw failure; } });
	const coordinator = new SourceWriteLifecycleCoordinator();
	const writer = await coordinator.begin(() => fixture.repository.begin('maintained', sourceMetadata()));
	await writer.write([Float32Array.of(0.25, -0.5)]);
	const maintenance = coordinator.beginMaintenance();
	try {
		await assert.rejects(maintenance.abortActive(), error => error === failure);
		assert.equal(fixture.chunkTokens().length, 1);
		await maintenance.abortActive();
		assert.equal(attempts, 2);
		assert.deepEqual(fixture.chunkTokens(), []);
	} finally {
		maintenance.release();
	}
});

test('abort of a managed source joins publication before releasing its maintenance admission', async () => {
	const entered = deferred<void>();
	const resume = deferred<void>();
	const fixture = sourceWriterFixture({
		async onPutMetadata() { entered.resolve(); await resume.promise; },
	});
	const coordinator = new SourceWriteLifecycleCoordinator();
	const writer = await coordinator.begin(() => fixture.repository.begin('publishing', sourceMetadata()));
	await writer.write([Float32Array.of(0.25, -0.5)]);
	const committing = writer.commit();
	await entered.promise;
	let aborted = false, maintained = false;
	const abort = writer.abort().then(() => { aborted = true; });
	await new Promise<void>(resolve => { setImmediate(resolve); });
	const maintenance = coordinator.beginMaintenance();
	const cleared = maintenance.abortActive().then(() => { maintained = true; });
	try {
		await new Promise<void>(resolve => { setImmediate(resolve); });
		assert.deepEqual({ aborted, maintained }, { aborted: false, maintained: false });
	} finally {
		resume.resolve();
		await Promise.all([committing, abort, cleared]);
		maintenance.release();
	}
	assert.ok(fixture.metadata.has('publishing'));
});

test('a refused second commit cannot hide the first publication from source maintenance', async () => {
	const entered = deferred<void>();
	const resume = deferred<void>();
	const fixture = sourceWriterFixture({
		async onPutMetadata() { entered.resolve(); await resume.promise; },
	});
	const coordinator = new SourceWriteLifecycleCoordinator();
	const writer = await coordinator.begin(() => fixture.repository.begin('one-publication', sourceMetadata()));
	await writer.write([Float32Array.of(0.25, -0.5)]);
	const committing = writer.commit();
	await entered.promise;
	await assert.rejects(writer.commit(), /already committing|closed/u);
	let maintained = false;
	const maintenance = coordinator.beginMaintenance();
	const clearing = maintenance.abortActive().then(() => { maintained = true; });
	try {
		await new Promise<void>(resolve => { setImmediate(resolve); });
		assert.equal(maintained, false);
	} finally {
		resume.resolve();
		await Promise.all([committing, clearing]);
		maintenance.release();
	}
});

test('a source abort retains staging until its body is removed and can retry a failed lease release', async () => {
	const deleteFailure = new Error('Temporary source body deletion failure.');
	const releaseFailure = new Error('Temporary source lease release failure.');
	let deletions = 0, releases = 0;
	const fixture = sourceWriterFixture({
		onDeleteChunks() { if (++deletions === 1) throw deleteFailure; },
		onRelease() { if (++releases === 1) throw releaseFailure; },
	});
	const writer = await fixture.repository.begin('retry-source', sourceMetadata());
	await writer.write([Float32Array.of(0.25, -0.5)]);
	await assert.rejects(writer.abort(), error => error === deleteFailure);
	assert.equal(releases, 0);
	assert.equal(fixture.chunkTokens().length, 1);
	await assert.rejects(writer.abort(), error => error === releaseFailure);
	assert.deepEqual(fixture.chunkTokens(), []);
	await Promise.all([writer.abort(), writer.abort()]);
	assert.deepEqual({ deletions, releases }, { deletions: 2, releases: 2 });
	await assert.rejects(writer.commit(), /closed/u);
});

test('a refused publication can retry staged-body cleanup without attempting publication again', async () => {
	const failure = new Error('Temporary staging deletion failure.');
	let deletions = 0, releases = 0;
	const fixture = sourceWriterFixture({
		onDeleteChunks(token) {
			assert.notEqual(token, 'old-token');
			if (++deletions === 1) throw failure;
		},
		onRelease() { releases++; },
	});
	fixture.seedPrevious();
	const writer = await fixture.repository.begin('source-a', sourceMetadata());
	await writer.write([Float32Array.of(0.25, -0.5)]);
	await assert.rejects(writer.commit(), { name: 'AggregateError' });
	assert.equal(releases, 0);
	assert.equal(fixture.chunkTokens().length, 2);
	await writer.abort();
	assert.deepEqual(fixture.metadata.get('source-a'), fixture.previous);
	assert.deepEqual(fixture.chunkTokens(), ['old-token']);
	assert.deepEqual({ deletions, releases }, { deletions: 2, releases: 1 });
});

test('source commit cancellation before metadata publication discards staging and preserves an overwrite target', async () => {
	const controller = new AbortController();
	const hooks: FixtureHooks = {};
	const fixture = sourceWriterFixture(hooks);
	fixture.seedPrevious();
	const writer = await fixture.repository.begin('source-a', sourceMetadata());
	await writer.write([Float32Array.of(0.5, -0.5)], { signal: controller.signal });
	hooks.onGetMetadata = () => {
		controller.abort(abortReason('cancel before source publication'));
	};

	await assert.rejects(
		writer.commit({}, { signal: controller.signal, ifAbsent: false, expectedSourceToken: 'old-token' }),
		(error: unknown) => error instanceof Error && error.name === 'AbortError',
	);
	await writer.abort();
	assert.deepEqual(fixture.metadata.get('source-a'), fixture.previous);
	assert.deepEqual(fixture.chunkTokens(), ['old-token']);
});

test('source commit treats a resolved metadata put as its publication point despite late cancellation', async () => {
	const controller = new AbortController();
	const hooks: FixtureHooks = {};
	const fixture = sourceWriterFixture(hooks);
	fixture.seedPrevious();
	const writer = await fixture.repository.begin('source-a', sourceMetadata());
	await writer.write([Float32Array.of(0.25, -0.25)], { signal: controller.signal });
	hooks.onPutMetadata = (record) => {
		if (record.sourceToken !== 'old-token') controller.abort(abortReason('cancel after source publication'));
	};

	const committed = await writer.commit({}, { signal: controller.signal, ifAbsent: false, expectedSourceToken: 'old-token' });
	assert.equal(controller.signal.aborted, true);
	assert.notEqual(committed.sourceToken, 'old-token');
	assert.deepEqual(fixture.metadata.get('source-a'), committed);
	assert.deepEqual(fixture.chunkTokens(), [String(committed.sourceToken)]);
	await writer.abort();
	assert.deepEqual(fixture.metadata.get('source-a'), committed);
	assert.deepEqual(fixture.chunkTokens(), [String(committed.sourceToken)]);
});

test('a metadata port that rejects after publication restores prior metadata before deleting new payload', async () => {
	const reason = abortReason('metadata put rejected after publication');
	const hooks: FixtureHooks = {};
	const fixture = sourceWriterFixture(hooks);
	fixture.seedPrevious();
	let rejectedNewPut = false;
	hooks.onPutMetadata = (record) => {
		if (record.sourceToken !== 'old-token' && !rejectedNewPut) {
			rejectedNewPut = true;
			throw reason;
		}
	};
	const writer = await fixture.repository.begin('source-a', sourceMetadata());
	await writer.write([Float32Array.of(0.75, -0.75)]);

	await assert.rejects(
		writer.commit({}, { ifAbsent: false, expectedSourceToken: 'old-token' }),
		(error: unknown) => error instanceof Error && error.name === 'AbortError',
	);
	assert.deepEqual(fixture.metadata.get('source-a'), fixture.previous);
	assert.deepEqual(fixture.chunkTokens(), ['old-token']);
});

test('publication-error reconciliation cannot overwrite a concurrent metadata replacement', async () => {
	const reason = abortReason('metadata put failed after a concurrent replacement');
	const hooks: FixtureHooks = {};
	const fixture = sourceWriterFixture(hooks);
	fixture.seedPrevious();
	const replacement = { ...fixture.previous, name: 'concurrent winner' };
	hooks.onPutMetadata = (record) => {
		if (record.sourceToken !== 'old-token') {
			fixture.metadata.set('source-a', structuredClone(replacement));
			throw reason;
		}
	};
	const writer = await fixture.repository.begin('source-a', sourceMetadata());
	await writer.write([Float32Array.of(0.6, -0.6)]);

	await assert.rejects(writer.commit({}, { ifAbsent: false, expectedSourceToken: 'old-token' }), (error: unknown) => error === reason);
	assert.deepEqual(fixture.metadata.get('source-a'), replacement);
	assert.deepEqual(fixture.chunkTokens(), ['old-token']);
});

test('a rejected first publication removes metadata before deleting its payload', async () => {
	const reason = abortReason('first metadata put rejected after publication');
	const hooks: FixtureHooks = {
		onPutMetadata: () => { throw reason; },
	};
	const fixture = sourceWriterFixture(hooks);
	const writer = await fixture.repository.begin('source-a', sourceMetadata());
	await writer.write([Float32Array.of(0.1, -0.1)]);

	await assert.rejects(
		writer.commit(),
		(error: unknown) => error instanceof Error && error.name === 'AbortError',
	);
	assert.equal(fixture.metadata.has('source-a'), false);
	assert.deepEqual(fixture.chunkTokens(), []);
});

test('if-absent commit preserves a winner and deletes loser staging', async () => {
	const fixture = sourceWriterFixture({});
	fixture.seedPrevious();
	const writer = await fixture.repository.begin('source-a', sourceMetadata());
	await writer.write([Float32Array.of(0.4, -0.4)]);

	await assert.rejects(writer.commit({}, { ifAbsent: true }), /already exists|if-absent/iu);
	assert.deepEqual(fixture.metadata.get('source-a'), fixture.previous);
	assert.deepEqual(fixture.chunkTokens(), ['old-token']);
});

test('abort cannot race a commit owner into publishing metadata for deleted staging', async () => {
	const enteredMetadataRead = deferred<void>();
	const releaseMetadataRead = deferred<void>();
	const hooks: FixtureHooks = {
		onGetMetadata: async () => {
			enteredMetadataRead.resolve();
			await releaseMetadataRead.promise;
		},
	};
	const fixture = sourceWriterFixture(hooks);
	fixture.seedPrevious();
	const writer = await fixture.repository.begin('source-a', sourceMetadata());
	await writer.write([Float32Array.of(0.2, -0.2)]);
	const committing = writer.commit({}, { ifAbsent: false, expectedSourceToken: 'old-token' });
	await enteredMetadataRead.promise;
	await writer.abort();
	releaseMetadataRead.resolve();
	const committed = await committing;

	assert.deepEqual(fixture.metadata.get('source-a'), committed);
	assert.deepEqual(fixture.chunkTokens(), [String(committed.sourceToken)]);
});

test('failure to collect an overwritten payload does not turn a published source into a failed commit', async () => {
	const hooks: FixtureHooks = {
		onDeleteStored: () => { throw new Error('simulated old-payload cleanup failure'); },
	};
	const fixture = sourceWriterFixture(hooks);
	fixture.seedPrevious();
	const writer = await fixture.repository.begin('source-a', sourceMetadata());
	await writer.write([Float32Array.of(0.3, -0.3)]);
	const committed = await writer.commit({}, { ifAbsent: false, expectedSourceToken: 'old-token' });

	assert.deepEqual(fixture.metadata.get('source-a'), committed);
	assert.ok(fixture.chunkTokens().includes(String(committed.sourceToken)));
});

test('concurrent writes fail closed without publishing duplicate chunk indices or leaving staging', async () => {
	const enteredFirstWrite = deferred<void>();
	const releaseFirstWrite = deferred<void>();
	let writeCalls = 0;
	const fixture = sourceWriterFixture({
		onWriteChunk: async () => {
			writeCalls += 1;
			if (writeCalls !== 1) return;
			enteredFirstWrite.resolve();
			await releaseFirstWrite.promise;
		},
	});
	const writer = await fixture.repository.begin('source-a', sourceMetadata());
	const first = writer.write([Float32Array.of(0.1, -0.1)]);
	await enteredFirstWrite.promise;
	const second = writer.write([Float32Array.of(0.2, -0.2)]);
	releaseFirstWrite.resolve();

	const results = await Promise.allSettled([first, second]);
	assert.equal(results.every((result) => result.status === 'rejected'), true);
	assert.equal(writeCalls, 1);
	assert.deepEqual(fixture.chunkTokens(), []);
	await assert.rejects(writer.commit(), /closed|concurrent/iu);
});

test('abort waits for an active write and removes the chunk persisted after abort began', async () => {
	const enteredWrite = deferred<void>();
	const releaseWrite = deferred<void>();
	const fixture = sourceWriterFixture({
		onWriteChunk: async () => {
			enteredWrite.resolve();
			await releaseWrite.promise;
		},
	});
	const writer = await fixture.repository.begin('source-a', sourceMetadata());
	const writing = writer.write([Float32Array.of(0.3, -0.3)]);
	await enteredWrite.promise;
	const aborting = writer.abort();
	releaseWrite.resolve();

	await assert.rejects(writing, /closed|aborted/iu);
	await aborting;
	assert.deepEqual(fixture.chunkTokens(), []);
	await assert.rejects(writer.commit(), /closed/iu);
});

test('commit racing an active write closes the writer and cannot publish partial metadata', async () => {
	const enteredWrite = deferred<void>();
	const releaseWrite = deferred<void>();
	const fixture = sourceWriterFixture({
		onWriteChunk: async () => {
			enteredWrite.resolve();
			await releaseWrite.promise;
		},
	});
	const writer = await fixture.repository.begin('source-a', sourceMetadata());
	const writing = writer.write([Float32Array.of(0.35, -0.35)]);
	await enteredWrite.promise;
	const committing = writer.commit();
	releaseWrite.resolve();

	await assert.rejects(writing, /closed|aborted/iu);
	await assert.rejects(committing, /write is active/iu);
	assert.equal(fixture.metadata.has('source-a'), false);
	assert.deepEqual(fixture.chunkTokens(), []);
});

test('concurrent derived-source publication keeps one immutable winner and deletes loser chunks', async () => {
	const bothCheckedTarget = deferred<void>();
	const releaseTargetChecks = deferred<void>();
	let targetChecks = 0;
	const fixture = sourceWriterFixture({
		onGetMetadata: async (record, sourceId) => {
			if (sourceId !== 'derived-source' || record) return;
			targetChecks += 1;
			if (targetChecks === 2) bothCheckedTarget.resolve();
			await releaseTargetChecks.promise;
		},
	});
	fixture.seedBase();
	const replacement = [{ index: 0, channels: [Float32Array.of(0.4, -0.4)] }];
	const first = fixture.repository.writeDerived('derived-source', 'base-source', replacement);
	const second = fixture.repository.writeDerived('derived-source', 'base-source', replacement);
	await bothCheckedTarget.promise;
	releaseTargetChecks.resolve();

	const results = await Promise.allSettled([first, second]);
	const fulfilled = results.filter((result) => result.status === 'fulfilled');
	const rejected = results.filter((result) => result.status === 'rejected');
	assert.equal(fulfilled.length, 1);
	assert.equal(rejected.length, 1);
	assert.match(String((rejected[0] as PromiseRejectedResult).reason), /immutable|already exists/iu);
	const winner = (fulfilled[0] as PromiseFulfilledResult<StorageRecord>).value;
	assert.deepEqual(fixture.metadata.get('derived-source'), winner);
	assert.deepEqual(fixture.chunkTokens(), [String(winner.sourceToken)]);
});

test('a rejected derived publication removes both metadata and replacement chunks', async () => {
	const reason = new Error('derived metadata put failed after publication');
	const fixture = sourceWriterFixture({
		onPutMetadata: (record) => {
			if (record.id === 'derived-source') throw reason;
		},
	});
	fixture.seedBase();

	await assert.rejects(
		fixture.repository.writeDerived('derived-source', 'base-source', [{
			index: 0,
			channels: [Float32Array.of(0.4, -0.4)],
		}]),
		(error: unknown) => error === reason,
	);
	assert.equal(fixture.metadata.has('derived-source'), false);
	assert.equal(fixture.metadata.has('base-source'), true);
	assert.deepEqual(fixture.chunkTokens(), []);
});

test('base deletion fences a derived source whose replacement payload is still staging', async () => {
	const enteredChunkWrite = deferred<void>();
	const releaseChunkWrite = deferred<void>();
	const fixture = sourceWriterFixture({
		onWriteChunk: async () => {
			enteredChunkWrite.resolve();
			await releaseChunkWrite.promise;
		},
	});
	fixture.seedBase();
	const sources = new SourceRepository({
		records: fixture.records as never,
		writer: fixture.repository,
		reader: {} as never,
		media: { deleteAsset: async () => undefined } as never,
		analysis: { delete: async () => undefined } as never,
		opfs: {} as never,
		pcm: {} as never,
	});
	const publishing = sources.writeDerived('derived-source', 'base-source', [{
		index: 0,
		channels: [Float32Array.of(0.4, -0.4)],
	}]);
	await enteredChunkWrite.promise;
	await sources.delete('base-source');
	releaseChunkWrite.resolve();

	await assert.rejects(publishing, /base source.*changed|could not be found/iu);
	assert.equal(fixture.metadata.has('derived-source'), false);
	assert.deepEqual(fixture.chunkTokens(), []);
});

function abortReason(message: string): DOMException {
	return new DOMException(message, 'AbortError');
}

function deferred<Value>() {
	let resolve!: (value: Value) => void;
	const promise = new Promise<Value>((resolvePromise) => { resolve = resolvePromise; });
	return { promise, resolve };
}
