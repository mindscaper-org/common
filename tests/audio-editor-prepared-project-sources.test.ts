/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createPreparedProjectSources, type PreparedProjectSourceEntry } from '../src/common/editor/controller/source/internal/prepared-project-sources.ts';
import { SourceChunkProviderRegistry } from '../src/common/editor/controller/source/source-chunk-provider-registry.ts';
import { deferred as createTestDeferred } from './helpers/async-test-control.ts';

test('prepared provider publication transfers ownership before awaiting prior cleanup', async () => {
	const cleanup = deferred<void>();
	let priorDisposals = 0;
	let candidateDisposals = 0;
	const prior = Object.freeze({
		dispose() {
			priorDisposals += 1;
			return cleanup.promise;
		},
	});
	const candidate = Object.freeze({
		dispose() { candidateDisposals += 1; },
	});
	const providers = new SourceChunkProviderRegistry<string, unknown>([['source', prior]]);
	const prepared = new Map([[
		'source',
		Object.freeze({ kind: 'provider' as const, value: candidate }),
	]]);
	const ownership = createPreparedProjectSources({
		prepared,
		sourceBuffers: new Map(),
		sourceChunkProviders: providers,
		cacheSourceBuffer: () => undefined,
		throwIfAborted: () => undefined,
	});
	let settled = false;
	const committing = ownership.commit((inputs) => {
		assert.strictEqual(inputs.chunkSources.get('source'), candidate);
		return 'applied';
	}).then((result) => {
		settled = true;
		return result;
	});

	await Promise.resolve();
	await Promise.resolve();
	assert.equal(priorDisposals, 1);
	assert.equal(candidateDisposals, 0);
	assert.equal(settled, false);
	assert.strictEqual(providers.get('source'), candidate);
	cleanup.resolve();
	assert.equal(await committing, 'applied');
	await ownership.discard();
	assert.equal(candidateDisposals, 0);

	providers.clear();
	await providers.drain();
	assert.equal(candidateDisposals, 1);
});

test('cleanup failure after publication leaves the candidate registry-owned', async () => {
	const cleanupFailure = new Error('prior cleanup failed');
	let candidateDisposals = 0;
	const candidate = Object.freeze({
		dispose() { candidateDisposals += 1; },
	});
	const providers = new SourceChunkProviderRegistry<string, unknown>([[
		'source',
		Object.freeze({ dispose: () => Promise.reject(cleanupFailure) }),
	]]);
	const ownership = createPreparedProjectSources({
		prepared: new Map([[
			'source',
			Object.freeze({ kind: 'provider' as const, value: candidate }),
		]]),
		sourceBuffers: new Map(),
		sourceChunkProviders: providers,
		cacheSourceBuffer: () => undefined,
		throwIfAborted: () => undefined,
	});

	await assert.rejects(ownership.commit(() => undefined), (error: unknown) => error === cleanupFailure);
	await ownership.discard();
	assert.strictEqual(providers.get('source'), candidate);
	assert.equal(candidateDisposals, 0);

	providers.clear();
	await assert.rejects(providers.drain(), (error: unknown) => error === cleanupFailure);
	assert.equal(candidateDisposals, 1);
});

test('post-apply currentness failure retires the consumer before its candidate', async () => {
	const currentnessFailure = new Error('application became stale');
	const events: string[] = [];
	const ownership = createPreparedProjectSources({
		prepared: new Map([[
			'source',
			Object.freeze({
				kind: 'provider' as const,
				value: Object.freeze({ dispose: () => { events.push('provider:dispose'); } }),
			}),
		]]),
		sourceBuffers: new Map(),
		sourceChunkProviders: new Map(),
		cacheSourceBuffer: () => undefined,
		throwIfAborted: () => undefined,
	});

	await assert.rejects(ownership.commit(() => {
		events.push('consumer:apply');
	}, {
		assertCurrent() { throw currentnessFailure; },
		retireApplied() { events.push('consumer:retire'); },
	}), (error: unknown) => error === currentnessFailure);
	assert.deepEqual(events, ['consumer:apply', 'consumer:retire', 'provider:dispose']);
});

test('commit applies transient buffers and publishes prepared source ownership together', async () => {
	const sourceBuffers = new Map([['old', 'old buffer']]);
	const providers = new Map([['replaced', 'old provider']]);
	const cached: Array<readonly [string, string]> = [];
	const ownership = createPreparedProjectSources({
		prepared: new Map([
			['replaced', { kind: 'buffer' as const, value: 'new buffer' }],
			['new', { kind: 'provider' as const, value: 'new provider' }],
		]),
		sourceBuffers,
		sourceChunkProviders: providers,
		cacheSourceBuffer: (id, value) => { cached.push([id, value]); },
		throwIfAborted: () => undefined,
	});

	const result = await ownership.commit((inputs) => {
		assert.deepEqual([...inputs.sourceBuffers], [
			['old', 'old buffer'],
			['temporary', 'temporary buffer'],
			['replaced', 'new buffer'],
		]);
		assert.deepEqual([...inputs.chunkSources], [['new', 'new provider']]);
		assert.equal(providers.get('replaced'), 'old provider', 'publication waits for apply');
		return 'applied';
	}, { transientBuffers: new Map([['temporary', 'temporary buffer']]) });

	assert.equal(result, 'applied');
	assert.deepEqual(cached, [['replaced', 'new buffer']]);
	assert.deepEqual([...providers], [['new', 'new provider']]);
	await assert.rejects(ownership.commit(() => undefined), /already committed/u);
});

test('failed application reports retirement and provider cleanup failures together', async () => {
	const applicationFailure = new Error('apply failed');
	const retirementFailure = new Error('retire failed');
	const cleanupFailure = new Error('dispose failed');
	const ownership = createPreparedProjectSources({
		prepared: new Map([[
			'source',
			{ kind: 'provider' as const, value: { dispose: () => { throw cleanupFailure; } } },
		]]),
		sourceBuffers: new Map(),
		sourceChunkProviders: new Map(),
		cacheSourceBuffer: () => undefined,
		throwIfAborted: () => undefined,
	});

	await assert.rejects(ownership.commit(() => { throw applicationFailure; }, {
		retireApplied: () => { throw retirementFailure; },
	}), (error: unknown) => {
		assert.ok(error instanceof AggregateError);
		assert.equal(error.cause, cleanupFailure);
		assert.equal(error.errors[1], cleanupFailure);
		assert.ok(error.errors[0] instanceof AggregateError);
		assert.deepEqual(error.errors[0].errors, [applicationFailure, retirementFailure]);
		return true;
	});
	await assert.rejects(async () => ownership.discard(), (error: unknown) => error === cleanupFailure);
});

test('discard only reads live provider ownership when a staged provider needs cleanup', async () => {
	let inventoryReads = 0;
	let aliasDisposals = 0;
	let stagedDisposals = 0;
	const alias = { dispose() { aliasDisposals += 1; } };
	const staged = { dispose() { stagedDisposals += 1; } };
	const providers = new class extends Map<string, typeof alias> {
		override [Symbol.iterator]() { inventoryReads += 1; return super[Symbol.iterator](); }
	}([['other-source', alias]]);
	const prepare = (entries: readonly (readonly [string, PreparedProjectSourceEntry<string, typeof alias>])[]) => createPreparedProjectSources({
		prepared: new Map(entries), sourceBuffers: new Map(), sourceChunkProviders: providers,
		cacheSourceBuffer: () => undefined, throwIfAborted: () => undefined,
	});

	await prepare([['buffer', { kind: 'buffer', value: 'PCM' }]]).discard();
	assert.equal(inventoryReads, 0);
	await prepare([['different-owner', { kind: 'provider', value: alias }], ['fresh', { kind: 'provider', value: staged }]]).discard();
	assert.equal(inventoryReads, 1);
	assert.equal(aliasDisposals, 0);
	assert.equal(stagedDisposals, 1);
});

test('discard checks staged provider aliases without reading the live registry inventory', async () => {
	let inventoryReads = 0;
	const releases: string[] = [];
	const live = { dispose() { releases.push('live'); } };
	const staged = { dispose() { releases.push('staged'); } };
	const providers = new class extends SourceChunkProviderRegistry<string, object> {
		override [Symbol.iterator]() { inventoryReads += 1; return super[Symbol.iterator](); }
	}([['different-owner', live]]);
	const handoff = createPreparedProjectSources({
		prepared: new Map([
			['alias', { kind: 'provider' as const, value: live }],
			['private', { kind: 'provider' as const, value: staged }],
		]),
		sourceBuffers: new Map(),
		sourceChunkProviders: providers,
		cacheSourceBuffer: () => undefined,
		throwIfAborted: () => undefined,
	});

	await handoff.discard();
	assert.deepEqual(releases, ['staged']);
	assert.equal(inventoryReads, 0);
	assert.strictEqual(providers.get('different-owner'), live);
	providers.clear();
	await providers.drain();
	assert.deepEqual(releases, ['staged', 'live']);
});

for (const indexed of [true, false]) {
	test(`discard preserves a candidate adopted during another disposal in the ${indexed ? 'registry' : 'map'}`, async () => {
		const providers = indexed ? new SourceChunkProviderRegistry<string, object>() : new Map<string, object>();
		const releases: string[] = [];
		const adopted = { dispose() { releases.push('adopted'); } };
		const first = { dispose() { releases.push('first'); providers.set('playback', adopted); } };
		const handoff = createPreparedProjectSources({
			prepared: new Map([
				['first', { kind: 'provider' as const, value: first }],
				['pending', { kind: 'provider' as const, value: adopted }],
			]),
			sourceBuffers: new Map(),
			sourceChunkProviders: providers,
			cacheSourceBuffer: () => undefined,
			throwIfAborted: () => undefined,
		});

		await handoff.discard();
		assert.deepEqual(releases, ['first']);
		assert.strictEqual(providers.get('playback'), adopted);
	});
}

test('a failed disposal lookup in a prepared batch does not prevent other releases', async () => {
	const failure = new Error('Cannot obtain the prepared provider disposal method.');
	let releases = 0;
	const broken = { get dispose(): () => void { throw failure; } };
	const peer = { dispose() { releases += 1; } };
	const handoff = createPreparedProjectSources({
		prepared: new Map([
			['broken', { kind: 'provider' as const, value: broken }],
			['peer', { kind: 'provider' as const, value: peer }],
		]),
		sourceBuffers: new Map(),
		sourceChunkProviders: new SourceChunkProviderRegistry<string, object>(),
		cacheSourceBuffer: () => undefined,
		throwIfAborted: () => undefined,
	});

	await assert.rejects(async () => handoff.discard(), error => error === failure);
	assert.equal(releases, 1);
	await assert.rejects(async () => handoff.discard(), error => error === failure);
	assert.equal(releases, 1);
});

test('discard skips disposal lookup for live aliases in a prepared batch', async () => {
	let accessorReads = 0;
	const live = { get dispose(): () => void { accessorReads += 1; throw new Error('The active owner disposes this provider.'); } };
	const providers = new SourceChunkProviderRegistry<string, object>([['playback', live]]);
	const handoff = createPreparedProjectSources({
		prepared: new Map([['alias', { kind: 'provider' as const, value: live }]]),
		sourceBuffers: new Map(),
		sourceChunkProviders: providers,
		cacheSourceBuffer: () => undefined,
		throwIfAborted: () => undefined,
	});

	await handoff.discard();
	assert.equal(accessorReads, 0);
	assert.strictEqual(providers.get('playback'), live);
});

for (const cancel of ['discard', 'failed application'] as const) {
	test(`${cancel} preserves a candidate still owned by the detached project`, async () => {
		let disposals = 0;
		const prior = { dispose() { disposals += 1; } };
		const providers = new SourceChunkProviderRegistry<string, object>([['previous', prior]]);
		const replacement = providers.beginReplacement();
		const handoff = createPreparedProjectSources({
			prepared: new Map([['candidate', { kind: 'provider' as const, value: prior }]]),
			sourceBuffers: new Map(), sourceChunkProviders: providers,
			cacheSourceBuffer: () => undefined, throwIfAborted: () => undefined,
		});

		if (cancel === 'discard') await handoff.discard();
		else await assert.rejects(handoff.commit(() => { throw new Error('Apply failed'); }), /apply failed/iu);
		await replacement.rollback();
		assert.strictEqual(providers.get('previous'), prior);
		assert.equal(disposals, 0);
		providers.clear();
		await providers.drain();
		assert.equal(disposals, 1);
	});
}

for (const transfer of ['active adoption', 'detached adoption', 'registry retirement'] as const) {
	test(`deferred cleanup checks provider ownership after ${transfer}`, async () => {
		let disposals = 0;
		const provider = { dispose() { disposals += 1; } };
		const providers = new SourceChunkProviderRegistry<string, object>();
		const handoff = createPreparedProjectSources({
			prepared: new Map([['candidate', { kind: 'provider' as const, value: provider }]]),
			sourceBuffers: new Map(), sourceChunkProviders: providers,
			cacheSourceBuffer: () => undefined, throwIfAborted: () => undefined,
		});

		const discarding = handoff.discard();
		providers.set('adopted', provider);
		const replacement = transfer === 'detached adoption' ? providers.beginReplacement() : null;
		if (transfer === 'registry retirement') providers.delete('adopted');
		await discarding;
		await replacement?.rollback();

		const stillOwned = transfer !== 'registry retirement';
		assert.strictEqual(providers.get('adopted'), stillOwned ? provider : undefined);
		assert.equal(disposals, stillOwned ? 0 : 1);
		providers.clear();
		await providers.drain();
		assert.equal(disposals, 1);
	});
}

interface Deferred<Value> {
	readonly promise: Promise<Value>;
	resolve(value: Value): void;
}

function deferred<Value>(): Deferred<Value> {
	const { promise, resolve: resolvePromise } = createTestDeferred<Value>();
	return {
		promise,
		resolve(value) {
			if (!resolvePromise) throw new Error('Deferred resolve was unavailable.');
			resolvePromise(value);
		},
	};
}
