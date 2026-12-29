/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AiDenoiseSessions, type AiDenoisePort } from '../desktop/ai-denoise-sessions.ts';
import type { SherpaExecutionProvider } from '../desktop/assistance-sherpa-acceleration.ts';
import { fixtureError } from './helpers/fixture-error.ts';

const request = (id = 0) => ({ sessionId: id.toString(16).padStart(40, '0'), sampleRate: 48000, channelCount: 1 });
class Owner extends EventEmitter { isDestroyed() { return false; } }
class Port extends EventEmitter implements AiDenoisePort {
	readonly messages: unknown[] = [];
	closed = false;
	postMessage(value: unknown) { this.messages.push(value); }
	close() { if (!this.closed) { this.closed = true; this.emit('close'); } }
}
class Child extends EventEmitter {
	readonly pid = 1;
	killed = false;
	readonly posts: { value: unknown; ports: AiDenoisePort[] }[] = [];
	postMessage(value: unknown, ports: AiDenoisePort[] = []) { this.posts.push({ value, ports }); }
	kill() { this.killed = true; this.emit('exit'); }
}
test('only bounded, closed-shape session requests can reach process creation', async () => {
	const children: Child[] = [], errors: unknown[] = [];
	const sessions = new AiDenoiseSessions({ prepare: async () => ({ modelPath: '/private' }),
		spawn: () => { const child = new Child(); children.push(child); return child; },
		sampleRss: () => null, onError: error => errors.push(error) });
	const owner = new Owner();
	for (const value of [{ ...request(), modelPath: '/attacker' }, { ...request(), sampleRate: 44100 }, { ...request(), channelCount: 32 }]) {
		const port = new Port(); await sessions.open(value, port, owner);
		assert.ok(port.closed); assert.ok(!JSON.stringify(port.messages).includes('/private'));
	}
	assert.equal(children.length, 0);
	for (let id = 0; id < 4; id++) await sessions.open(request(id), new Port(), owner);
	assert.equal(children.length, 4);
	const refused = new Port(); await sessions.open(request(5), refused, owner); assert.ok(refused.closed);
	children[0]!.emit('message', 'closed');
	await sessions.open(request(5), new Port(), owner); assert.equal(children.length, 5);
	owner.emit('destroyed'); assert.ok(children.every(child => child.killed));
	assert.equal(owner.listenerCount('destroyed'), 0);
	sessions.dispose(); sessions.dispose();
	assert.equal(errors.length, 4);
});
test('shutdown during authentication revokes the pending request without spawning', async () => {
	let settle!: (value: Record<string, unknown>) => void, spawned = false;
	const sessions = new AiDenoiseSessions({ prepare: () => new Promise(resolve => { settle = resolve; }),
		spawn: () => { spawned = true; return new Child(); }, sampleRss: () => null, onError: () => undefined });
	const owner = new Owner(), port = new Port();
	const opening = sessions.open(request(), port, owner);
	sessions.dispose(); settle({}); await opening;
	assert.equal(spawned, false); assert.ok(port.closed); assert.equal(owner.listenerCount('destroyed'), 0);
});

test('closing a denoise rack port during model preparation returns its session slot', async () => {
	let settle!: (value: Record<string, unknown>) => void;
	let spawned = 0;
	const sessions = new AiDenoiseSessions({ prepare: () => new Promise(resolve => { settle = resolve; }),
		spawn: () => { spawned += 1; return new Child(); }, sampleRss: () => null, onError: () => undefined });
	const owner = new Owner(), port = new Port();
	const opening = sessions.open(request(), port, owner);
	port.close();
	const listenersAfterClose = owner.listenerCount('destroyed');
	settle({});
	await opening;
	sessions.dispose();
	assert.equal(listenersAfterClose, 0);
	assert.equal(spawned, 0);
});

test('CoreML can start denoising without staging a model for unused WebGPU fallback', async () => {
	const child = new Child();
	let stageCalls = 0;
	const sessions = new AiDenoiseSessions({
		prepare: async () => ({ modelPath: '/private/pinned.onnx', executionProviders: ['coreml', 'webgpu', 'cpu'] }),
		prepareWebGpuModel: async () => { stageCalls += 1; throw new Error('WebGPU model storage is full'); },
		spawn: () => child, sampleRss: () => null, onError: () => undefined,
	});
	const port = new Port();
	await sessions.open(request(), port, new Owner());
	child.emit('message', { type: 'ready' });
	const posts = [...child.posts];
	sessions.dispose();
	assert.equal(stageCalls, 0);
	assert.equal((posts[0]?.value as { provider: string }).provider, 'coreml');
	assert.deepEqual(posts[1]?.ports, [port]);
});

test('failed GPU preparation retires its process before CPU retry and never transfers the port twice', async () => {
	const children: Child[] = [];
	let derivedCleanups = 0;
	const sessions = new AiDenoiseSessions({ prepare: async () => ({ modelPath: '/private/pinned.onnx', executionProviders: ['webgpu', 'cpu'] }),
		prepareWebGpuModel: async (path) => {
			assert.equal(path, '/private/pinned.onnx');
			return { path: '/private/derived.onnx', dispose: async () => { derivedCleanups += 1; } };
		},
		spawn: () => { const child = new Child(); children.push(child); return child; }, sampleRss: () => null, onError: () => undefined });
	const owner = new Owner(), port = new Port();
	await sessions.open(request(), port, owner);
	assert.deepEqual(children[0]!.posts[0]!.ports, []);
	assert.equal((children[0]!.posts[0]!.value as { provider: string }).provider, 'webgpu');
	assert.equal((children[0]!.posts[0]!.value as { grant: { webGpuModelPath: string } }).grant.webGpuModelPath, '/private/derived.onnx');
	children[0]!.emit('message', { type: 'error', recoverable: true, message: 'GPU unavailable' });
	assert.equal(children[0]!.killed, true); assert.equal(children.length, 2); assert.equal(port.closed, false);
	assert.equal((children[1]!.posts[0]!.value as { provider: string }).provider, 'cpu');
	assert.equal((children[1]!.posts[0]!.value as { grant: { webGpuModelPath?: string } }).grant.webGpuModelPath, undefined);
	children[0]!.emit('message', { type: 'ready' });
	assert.equal(children[0]!.posts.length, 1);
	children[1]!.emit('message', { type: 'ready' });
	assert.deepEqual(children[1]!.posts[1]!.ports, [port]);
	children[1]!.emit('message', { type: 'error', recoverable: true, message: 'Live failure' });
	assert.equal(children.length, 2); assert.equal(children[1]!.killed, true);
	sessions.dispose();
	assert.equal(derivedCleanups, 1);
});

test('failed fallback process creation closes its held port without throwing from a native callback', async () => {
	const child = new Child(); let starts = 0;
	const sessions = new AiDenoiseSessions({ prepare: async () => ({ executionProviders: ['webgpu', 'cpu'] }),
		spawn: () => { if (starts++) throw new Error('spawn failed'); return child; }, sampleRss: () => null, onError: () => undefined });
	const port = new Port(); await sessions.open(request(), port, new Owner());
	assert.doesNotThrow(() => child.emit('message', { type: 'error', recoverable: true, message: 'GPU unavailable' }));
	assert.equal(port.closed, true); assert.equal(child.killed, true); sessions.dispose();
});

function scratchFailureFixture(providers: readonly SherpaExecutionProvider[], stage?: () => Promise<{ scratchError: unknown }>) {
	const children: Child[] = [], errors: unknown[] = [];
	const owner = new Owner(), port = new Port();
	const scratchError = fixtureError('WebGPU staging directory is full', { code: 'ENOSPC' });
	const grant = { modelPath: '/private/pinned.onnx', executionProviders: providers };
	let stageCalls = 0;
	const sessions = new AiDenoiseSessions({
		prepare: async () => grant,
		prepareWebGpuModel: async path => {
			assert.equal(path, grant.modelPath);
			stageCalls += 1;
			return stage ? await stage() : { scratchError };
		},
		spawn: () => { const child = new Child(); children.push(child); return child; },
		sampleRss: () => null,
		onError: error => errors.push(error),
	});
	return { sessions, children, errors, owner, port, scratchError, grant, stageCalls: () => stageCalls };
}

for (const { providers, next } of [
	{ providers: ['webgpu', 'cpu'], next: 'cpu' },
	{ providers: ['webgpu', 'coreml', 'cpu'], next: 'coreml' },
] as const) {
	test(`WebGPU scratch refusal advances to the next authorized ${next} provider before handing over PCM`, async t => {
		const run = scratchFailureFixture(providers);
		t.after(() => run.sessions.dispose());
		await run.sessions.open(request(), run.port, run.owner);
		assert.equal(run.stageCalls(), 1);
		assert.equal(run.children.length, 1);
		const child = run.children[0]!;
		assert.deepEqual(child.posts, [{ value: { type: 'prepare', request: request(), provider: next, grant: run.grant }, ports: [] }]);
		assert.equal(run.port.closed, false);
		assert.deepEqual(run.port.messages, []);
		assert.deepEqual(run.errors, [run.scratchError]);
		child.emit('message', { type: 'ready' });
		assert.deepEqual(child.posts[1], { value: { type: 'attach' }, ports: [run.port] });
	});
}

test('CoreML warmup failure followed by WebGPU scratch refusal leaves the current port for CPU', async t => {
	const run = scratchFailureFixture(['coreml', 'webgpu', 'cpu']);
	t.after(() => run.sessions.dispose());
	await run.sessions.open(request(), run.port, run.owner);
	assert.equal(run.stageCalls(), 0);
	const coreml = run.children[0]!;
	const error = { type: 'error', recoverable: true, message: 'CoreML unavailable' };
	coreml.emit('message', error);
	await setImmediate();
	assert.equal(coreml.killed, true);
	assert.equal(run.stageCalls(), 1);
	assert.equal(run.children.length, 2);
	const cpu = run.children[1]!;
	assert.deepEqual(cpu.posts, [{ value: { type: 'prepare', request: request(), provider: 'cpu', grant: run.grant }, ports: [] }]);
	coreml.emit('message', { type: 'ready' });
	assert.equal(coreml.posts.length, 1);
	assert.equal(run.port.closed, false);
	assert.deepEqual(run.port.messages, []);
	assert.equal((run.errors[0] as Error).message, error.message);
	assert.equal(run.errors[1], run.scratchError);
	cpu.emit('message', { type: 'ready' });
	assert.deepEqual(cpu.posts[1], { value: { type: 'attach' }, ports: [run.port] });
});

test('strict validation keeps WebGPU as the sole route on a classified scratch refusal', async t => {
	const original = process.env;
	process.env = { ...original, SOUNDSCAPER_LOCAL_ASSISTANCE_REAL_MODELS: '1',
		SOUNDSCAPER_ASSISTANCE_GPU_VALIDATION: '1', SOUNDSCAPER_ASSISTANCE_GPU_EVIDENCE_ROOT: '/private/evidence' };
	const run = scratchFailureFixture(['coreml', 'webgpu', 'cpu']);
	t.after(() => { run.sessions.dispose(); process.env = original; });
	await run.sessions.open(request(), run.port, run.owner);
	assert.equal(run.stageCalls(), 1);
	assert.equal(run.children.length, 0);
	assert.equal(run.port.closed, true);
	assert.equal((run.port.messages[0] as { type: string }).type, 'error');
	assert.deepEqual(run.errors, [run.scratchError]);
});

test('an unclassified read failure never retries a provider even with the same errno', async t => {
	const error = fixtureError('Reading the original model failed', { code: 'ENOSPC' });
	const run = scratchFailureFixture(['webgpu', 'cpu'], async () => { throw error; });
	t.after(() => run.sessions.dispose());
	await run.sessions.open(request(), run.port, run.owner);
	assert.equal(run.stageCalls(), 1);
	assert.equal(run.children.length, 0);
	assert.equal(run.port.closed, true);
	assert.deepEqual(run.errors, [error]);
});

test('revoking a session during WebGPU staging suppresses a late fallback', async t => {
	let signalStageStarted!: () => void, finishStaging!: (stage: { scratchError: unknown }) => void;
	const stageStarted = new Promise<void>(resolve => { signalStageStarted = resolve; });
	const stagePending = new Promise<{ scratchError: unknown }>(resolve => { finishStaging = resolve; });
	const run = scratchFailureFixture(['webgpu', 'cpu'], () => {
		signalStageStarted();
		return stagePending;
	});
	t.after(() => run.sessions.dispose());
	const opening = run.sessions.open(request(), run.port, run.owner);
	await stageStarted;
	run.port.close();
	finishStaging({ scratchError: run.scratchError });
	await opening;
	assert.equal(run.children.length, 0);
	assert.deepEqual(run.port.messages, []);
	assert.deepEqual(run.errors, []);
});
