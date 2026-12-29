/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createTimePitchScrub } from '../src/common/editor/controller/transport/internal/time-pitch-scrub.ts';
import { deferred as createTestDeferred } from './helpers/async-test-control.ts';

function deferred() {
	const { promise, resolve } = createTestDeferred<void>();
	return { promise, resolve };
}

function fixture(activate: () => Promise<void> = async () => {}) {
	let project = { id: 'project' }, blocked = false, resumes = 0, ended = 0, position = 17;
	let prepare = async (_project: typeof project, _abort: AbortController) => {};
	let prepareSources = (_signal: AbortSignal): boolean | Promise<boolean> => true;
	const grains: number[] = [], seeks: number[] = [];
	const service = createTimePitchScrub({
		engine: { getPositionFrames: () => position, getAudioContext() { resumes++; return activate(); },
			async scrub(frame) { grains.push(frame); return position = frame; }, seek(frame) { seeks.push(frame); return position = frame; }, endScrub() { ended++; } },
		getProject: () => project, blocked: () => blocked,
		prepareSources: (signal: AbortSignal) => prepareSources(signal),
		normalizeFrame: frame => Math.max(0, Math.round(frame)), prepare: (owner, abort) => prepare(owner, abort),
	});
	return { service, grains, seeks, resumes: () => resumes, ended: () => ended,
		setPrepare(next: typeof prepare) { prepare = next; }, setPrepareSources(next: typeof prepareSources) { prepareSources = next; },
		changeProject() { project = { ...project }; },
		block(value: boolean) { blocked = value; } };
}

test('scrub resumes its context in the input event and coalesces moves behind one cache preparation', async () => {
	const f = fixture(), gate = deferred(); let preparations = 0;
	f.setPrepare(async () => { preparations++; await gate.promise; });
	const first = f.service.request(10);
	assert.equal(f.resumes(), 1, 'activation begins synchronously before any cache await');
	const latest = f.service.request(30.4);
	assert.equal(first, latest);
	await Promise.resolve(); assert.equal(preparations, 1); assert.deepEqual(f.grains, []);
	gate.resolve(); assert.equal(await first, 30); assert.deepEqual(f.grains, [30]);
	await f.service.request(50); assert.equal(preparations, 1); assert.deepEqual(f.grains, [30, 50]);
	f.service.end(); assert.equal(f.ended(), 1);
});

for (const phase of ['before-preparation', 'pending'] as const) test(`pointer release retires ${phase} without a late raw or processed grain`, async () => {
	const f = fixture(), gate = deferred(); let owned: AbortController | undefined;
	f.setPrepare(async (_project, abort) => { owned = abort; await gate.promise; });
	const pending = f.service.request(100);
	if (phase === 'pending') await Promise.resolve();
	f.service.end();
	if (owned) assert.equal(owned.signal.aborted, true);
	gate.resolve(); assert.equal(await pending, 17); assert.deepEqual(f.grains, []); assert.deepEqual(f.seeks, []);
});

test('a replacement project with the same ID owns only its new scrub request', async () => {
	const f = fixture(), old = deferred(), fresh = deferred(); let calls = 0;
	f.setPrepare(async () => { await (calls++ === 0 ? old : fresh).promise; });
	const first = f.service.request(10); await Promise.resolve(); f.changeProject();
	const next = f.service.request(80); await Promise.resolve();
	old.resolve(); assert.equal(await first, 17); assert.deepEqual(f.grains, []);
	fresh.resolve(); assert.equal(await next, 80); assert.deepEqual(f.grains, [80]);
});

test('genuine cache failures refuse the grain and a new gesture can retry', async () => {
	const f = fixture();
	f.setPrepare(async () => { throw new Error('Cache failure'); });
	await assert.rejects(Promise.resolve(f.service.request(100)), /Cache failure/);
	assert.deepEqual(f.grains, []); assert.deepEqual(f.seeks, []);
	f.setPrepare(async () => {}); assert.equal(await f.service.request(200), 200);
});

test('recording admission prevents preparation and retires a request that became blocked', async () => {
	const f = fixture(), gate = deferred();
	f.block(true); assert.equal(f.service.request(100), 17); assert.equal(f.resumes(), 0);
	f.block(false); f.setPrepare(async () => { await gate.promise; });
	const pending = f.service.request(100); await Promise.resolve(); f.block(true); gate.resolve();
	assert.equal(await pending, 17); assert.deepEqual(f.grains, []);
	f.block(false); assert.equal(await f.service.request(200), 200);
});

test('an offline gesture moves the playhead silently and a new gesture retries audible scrubbing', async () => {
	const f = fixture();
	let probes = 0, preparations = 0;
	f.setPrepareSources(async () => ++probes > 1);
	f.setPrepare(async () => { preparations++; });
	const first = f.service.request(100);
	const latest = f.service.request(200);
	assert.equal(latest, first);
	assert.equal(await latest, 200);
	assert.equal(await f.service.request(300), 300);
	assert.deepEqual(f.seeks, [200, 300]);
	assert.deepEqual(f.grains, []);
	assert.equal(probes, 1);
	assert.equal(preparations, 0);

	f.service.end();
	assert.equal(await f.service.request(400), 400);
	assert.equal(probes, 2);
	assert.equal(preparations, 1);
	assert.deepEqual(f.grains, [400]);
});

test('releasing a pointer aborts source recovery and prevents late cache work or seeks', async () => {
	const f = fixture(), gate = deferred();
	let owned: AbortSignal | undefined, preparations = 0;
	f.setPrepareSources(async signal => { owned = signal; await gate.promise; return true; });
	f.setPrepare(async () => { preparations++; });
	const pending = f.service.request(100);
	await Promise.resolve();
	assert.ok(owned);
	assert.equal(f.service.request(200), 200, 'the cursor moves while the linked source is still being verified');
	f.service.end();
	assert.equal(owned.aborted, true);
	gate.resolve();
	assert.equal(await pending, 200);
	assert.equal(preparations, 0);
	assert.deepEqual(f.grains, []);
	assert.deepEqual(f.seeks, [100, 200]);
});

test('cursor-only scrubbing proceeds even when the audio context cannot resume', async () => {
	const f = fixture(async () => { throw new Error('Audio context unavailable'); });
	f.setPrepareSources(() => false);
	assert.equal(await f.service.request(100), 100);
	assert.deepEqual(f.seeks, [100]);
	assert.deepEqual(f.grains, []);
	f.service.end();
	f.setPrepareSources(() => true);
	await assert.rejects(Promise.resolve(f.service.request(200)), /Audio context unavailable/u);
	assert.deepEqual(f.grains, []);
});

test('legacy engines without scrub retain direct normalized seek without cache work', () => {
	const project = {};
	const service = createTimePitchScrub({ engine: { getPositionFrames: () => 0, seek: frame => frame },
		getProject: () => project, blocked: () => false, normalizeFrame: Math.round,
		prepareSources() { throw new Error('A legacy seek does not consume linked audio'); },
		async prepare() { throw new Error('A legacy seek does not consume processed audio'); } });
	assert.equal(service.request(100.4), 100);
});
