/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { SourceChunkProviderRegistry } from '../src/common/editor/controller/source/source-chunk-provider-registry.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

test('provider replacement starts cleanup synchronously and drain waits for it', async () => {
	const cleanup = deferred<void>();
	let disposeCalls = 0;
	const prior = {
		dispose() {
			disposeCalls += 1;
			return cleanup.promise;
		},
	};
	const registry = new SourceChunkProviderRegistry<string, unknown>([['source', prior]]);

	assert.strictEqual(registry.set('source', { current: true }), registry);
	assert.equal(disposeCalls, 1);
	let drained = false;
	const draining = registry.drain().then(() => {
		drained = true;
	});
	await Promise.resolve();
	assert.equal(drained, false);

	cleanup.resolve();
	await draining;
	assert.equal(drained, true);
});

test('shared providers retire only after their final registry reference disappears', async () => {
	let disposeCalls = 0;
	const shared = {
		dispose() {
			disposeCalls += 1;
		},
	};
	const registry = new SourceChunkProviderRegistry<string, unknown>([
		['left', shared],
		['right', shared],
	]);

	assert.equal(registry.delete('left'), true);
	assert.equal(disposeCalls, 0);
	assert.strictEqual(registry.set('right', shared), registry);
	assert.equal(disposeCalls, 0);
	assert.equal(registry.delete('missing'), false);
	assert.equal(registry.delete('right'), true);
	assert.equal(disposeCalls, 1);

	registry.set('reused-after-retirement', shared);
	registry.clear();
	assert.equal(disposeCalls, 1);
	await registry.drain();
});

test('ordinary provider replacements do not scan live aliases', async (context) => {
	const retired: number[] = [];
	const registry = new SourceChunkProviderRegistry<number, object>(
		createFixtureArray(64, (index) => [index, { dispose() { retired.push(index); } }]),
	);
	let visited = 0;
	const values: (this: Map<unknown, unknown>) => MapIterator<unknown> = Map.prototype.values;
	const observer = context.mock.method(Map.prototype, 'values', function (this: Map<unknown, unknown>) {
		const iterator = values.call(this);
		if (this !== registry) return iterator;
		const next = iterator.next.bind(iterator);
		iterator.next = () => {
			const step = next();
			if (!step.done) visited += 1;
			return step;
		};
		return iterator;
	});

	try {
		for (let index = 0; index < 64; index += 1) registry.set(index, {});
	} finally { observer.mock.restore(); }
	await registry.drain();

	assert.equal(visited, 0);
	assert.deepEqual(retired, createFixtureArray(64, (index) => index));
	assert.equal(registry.size, 64);
});

test('clear retires each distinct disposable provider and accepts ordinary values', async () => {
	const calls: string[] = [];
	const first = { dispose: () => calls.push('first') };
	const second = { dispose: () => calls.push('second') };
	const registry = new SourceChunkProviderRegistry<string, unknown>([
		['first', first],
		['first-alias', first],
		['ordinary', Object.freeze({ ordinary: true })],
		['second', second],
	]);

	registry.clear();
	assert.equal(registry.size, 0);
	assert.deepEqual(calls, ['first', 'second']);
	await registry.drain();
});

test('drain keeps one cleanup failure sticky without duplicating it', async () => {
	const failure = new Error('cleanup failed');
	const registry = new SourceChunkProviderRegistry<string, unknown>([[
		'source',
		{ dispose: () => Promise.reject(failure) },
	]]);

	registry.clear();
	await assert.rejects(registry.drain(), (error: unknown) => error === failure);
	await assert.rejects(registry.drain(), (error: unknown) => error === failure);
});

test('drain keeps aggregate cleanup failures sticky in retirement order without duplication', async () => {
	const firstFailure = new Error('first cleanup failed');
	const secondFailure = new Error('second cleanup failed');
	const firstCleanup = deferred<void>();
	const registry = new SourceChunkProviderRegistry<string, unknown>([
		['first', { dispose: () => firstCleanup.promise }],
		['second', { dispose: () => {
			throw secondFailure;
		} }],
	]);

	registry.clear();
	const draining = registry.drain();
	firstCleanup.reject(firstFailure);
	await assert.rejects(draining, (error: unknown) => {
		assert.ok(error instanceof AggregateError);
		assert.deepEqual(error.errors, [firstFailure, secondFailure]);
		return true;
	});
	await assert.rejects(registry.drain(), (error: unknown) => {
		assert.ok(error instanceof AggregateError);
		assert.deepEqual(error.errors, [firstFailure, secondFailure]);
		return true;
	});
});

test('drain includes cleanup work added while an earlier retirement is pending', async () => {
	const firstCleanup = deferred<void>();
	const secondCleanup = deferred<void>();
	const registry = new SourceChunkProviderRegistry<string, unknown>([
		['first', { dispose: () => firstCleanup.promise }],
		['second', { dispose: () => secondCleanup.promise }],
	]);

	registry.delete('first');
	let drained = false;
	const draining = registry.drain().then(() => {
		drained = true;
	});
	registry.delete('second');
	firstCleanup.resolve();
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(drained, false);

	secondCleanup.resolve();
	await draining;
	assert.equal(drained, true);
});

test('replacement commit detaches the prior registry and retires it after staging', async () => {
	const calls: string[] = [];
	const prior = { dispose: () => calls.push('prior') };
	const current = { dispose: () => calls.push('current') };
	const registry = new SourceChunkProviderRegistry<string, unknown>([['source', prior]]);

	const replacement = registry.beginReplacement();
	assert.equal(registry.size, 0);
	assert.deepEqual(calls, []);
	registry.set('source', current);

	await replacement.commit();
	assert.strictEqual(registry.get('source'), current);
	assert.deepEqual(calls, ['prior']);
	registry.clear();
	await registry.drain();
	assert.deepEqual(calls, ['prior', 'current']);
});

test('replacement commit preserves a detached provider that is staged again', async () => {
	let disposeCalls = 0;
	const provider = { dispose: () => {
		disposeCalls += 1;
	} };
	const registry = new SourceChunkProviderRegistry<string, unknown>([['old-key', provider]]);
	const replacement = registry.beginReplacement();
	registry.set('new-key', provider);

	await replacement.commit();
	assert.equal(disposeCalls, 0);
	registry.clear();
	await registry.drain();
	assert.equal(disposeCalls, 1);
});

test('replacement commit checks new provider ownership without an inventory scan', async (context) => {
	const disposed: number[] = [];
	const prior = createFixtureArray(32, (index) => ({ dispose() { disposed.push(index); } }));
	const registry = new SourceChunkProviderRegistry<string, object>(prior.map((provider, index) => [`old-${String(index)}`, provider]));
	const replacement = registry.beginReplacement();
	const kept = prior.slice(0, 4);
	for (const [index, provider] of kept.entries()) registry.set(`kept-${String(index)}`, provider);
	for (let index = 0; index < 32; index += 1) registry.set(`new-${String(index)}`, {});

	let inventoryReads = 0;
	const values: (this: Map<unknown, unknown>) => MapIterator<unknown> = Map.prototype.values;
	const observer = context.mock.method(Map.prototype, 'values', function (this: Map<unknown, unknown>) {
		if (this === registry) inventoryReads += 1;
		return values.call(this);
	});
	try { await replacement.commit(); }
	finally { observer.mock.restore(); }

	assert.deepEqual(disposed, prior.slice(4).map((_, index) => index + 4));
	assert.deepEqual([...registry.values()].slice(0, 4), kept);
	assert.equal(inventoryReads, 0);
});

test('replacement rollback restores detached providers before draining staged providers', async () => {
	const cleanup = deferred<void>();
	let priorDisposeCalls = 0;
	let stagedDisposeCalls = 0;
	const prior = { dispose: () => {
		priorDisposeCalls += 1;
	} };
	const staged = { dispose() {
		stagedDisposeCalls += 1;
		return cleanup.promise;
	} };
	const registry = new SourceChunkProviderRegistry<string, unknown>([['source', prior]]);
	const replacement = registry.beginReplacement();
	registry.set('source', staged);

	const rollingBack = replacement.rollback();
	assert.equal(stagedDisposeCalls, 1);
	assert.equal(priorDisposeCalls, 0);
	assert.strictEqual(registry.get('source'), prior);
	cleanup.resolve();
	await rollingBack;

	assert.strictEqual(registry.get('source'), prior);
	assert.equal(priorDisposeCalls, 0);
});

test('replacement finalization unlocks the published registry before cleanup settles', async () => {
	const cleanup = deferred<void>();
	const registry = new SourceChunkProviderRegistry<string, unknown>([[
		'prior',
		{ dispose: () => cleanup.promise },
	]]);
	const replacement = registry.beginReplacement();
	const current = Object.freeze({ current: true });
	registry.set('current', current);

	const committing = replacement.commit();
	const extra = Object.freeze({ extra: true });
	assert.doesNotThrow(() => registry.set('extra', extra));
	assert.strictEqual(registry.get('current'), current);
	assert.strictEqual(registry.get('extra'), extra);
	cleanup.resolve();
	await committing;
});

test('replacement rollback restores detached providers before reporting cleanup failure', async () => {
	const failure = new Error('staged cleanup failed');
	const prior = Object.freeze({ stable: true });
	const registry = new SourceChunkProviderRegistry<string, unknown>([['source', prior]]);
	const replacement = registry.beginReplacement();
	registry.set('source', { dispose: () => Promise.reject(failure) });

	await assert.rejects(replacement.rollback(), (error: unknown) => error === failure);
	assert.strictEqual(registry.get('source'), prior);
	await assert.rejects(registry.drain(), (error: unknown) => error === failure);
});

for (const finalize of ['commit', 'rollback'] as const) {
	test(`replacement ${finalize} finalizes ownership when a provider disposal accessor throws`, async () => {
		const failure = new Error('Cannot obtain the disposal method.');
		let accessorReads = 0;
		let peerReleases = 0;
		const broken = { get dispose(): () => void { accessorReads += 1; throw failure; } };
		const peer = { dispose() { peerReleases += 1; } };
		const stable = {};
		const registry = new SourceChunkProviderRegistry<string, object>(finalize === 'commit'
			? [['broken', broken], ['peer', peer]]
			: [['stable', stable]]);
		const replacement = registry.beginReplacement();
		if (finalize === 'commit') registry.set('stable', stable);
		else {
			registry.set('broken', broken);
			registry.set('peer', peer);
		}

		await assert.rejects(replacement[finalize](), error => error === failure);
		assert.deepEqual([...registry], [['stable', stable]]);
		assert.equal(peerReleases, 1);
		assert.equal(registry.hasDetachedOrRetiredProvider(broken), true);
		assert.equal(accessorReads, 1);
		assert.doesNotThrow(() => registry.set('another', {}));
		await assert.rejects(registry.drain(), error => error === failure);
	});
}

test('replacement rollback does not retire a detached provider staged under another key', async () => {
	let disposeCalls = 0;
	const provider = { dispose: () => {
		disposeCalls += 1;
	} };
	const registry = new SourceChunkProviderRegistry<string, unknown>([['old-key', provider]]);
	const replacement = registry.beginReplacement();
	registry.set('new-key', provider);

	await replacement.rollback();
	assert.deepEqual([...registry.entries()], [['old-key', provider]]);
	assert.equal(disposeCalls, 0);
});

test('rollback restores every live alias of a detached provider', async () => {
	let releases = 0;
	const shared = { dispose() { releases += 1; } };
	const registry = new SourceChunkProviderRegistry<string, object>([['left', shared], ['right', shared]]);
	const replacement = registry.beginReplacement();
	registry.set('temporary', shared);
	await replacement.rollback();

	registry.delete('left');
	assert.equal(releases, 0);
	assert.strictEqual(registry.get('right'), shared);
	registry.delete('right');
	assert.equal(releases, 1);
	await registry.drain();
});

for (const finalize of ['commit', 'rollback'] as const) {
	test(`a detached provider removed during staging stays owned until replacement ${finalize}`, async () => {
		for (const remove of ['delete', 'clear', 'replace'] as const) {
			let priorDisposals = 0;
			const prior = { dispose() { priorDisposals += 1; } };
			const registry = new SourceChunkProviderRegistry<string, object>([['original', prior]]);
			const replacement = registry.beginReplacement();
			registry.set('temporary', prior);
			if (remove === 'delete') registry.delete('temporary');
			else if (remove === 'clear') registry.clear();
			else registry.set('temporary', {});

			assert.equal(priorDisposals, 0, 'the detached entry still owns the provider');
			await replacement[finalize]();
			assert.equal(priorDisposals, finalize === 'commit' ? 1 : 0);
			assert.equal(registry.get('original'), finalize === 'rollback' ? prior : undefined);
			registry.clear();
			await registry.drain();
			assert.equal(priorDisposals, 1);
		}
	});
}

test('replacement transactions are non-nestable and single-use', async () => {
	const registry = new SourceChunkProviderRegistry<string, unknown>();
	const replacement = registry.beginReplacement();
	assert.throws(() => registry.beginReplacement(), /already active/u);

	await replacement.commit();
	await assert.rejects(replacement.commit(), /already been finalized/u);
	await assert.rejects(replacement.rollback(), /already been finalized/u);
	const nextReplacement = registry.beginReplacement();
	await nextReplacement.rollback();
});

interface Deferred<Value> {
	readonly promise: Promise<Value>;
	resolve(value: Value): void;
	reject(error: unknown): void;
}

function deferred<Value>(): Deferred<Value> {
	let resolvePromise: ((value: Value) => void) | undefined;
	let rejectPromise: ((error: unknown) => void) | undefined;
	const promise = new Promise<Value>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});
	return {
		promise,
		resolve(value) {
			if (!resolvePromise) throw new Error('Deferred resolve was unavailable.');
			resolvePromise(value);
		},
		reject(error) {
			if (!rejectPromise) throw new Error('Deferred reject was unavailable.');
			rejectPromise(error);
		},
	};
}
