/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import filesystem, { readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { createTestTempDirectory } from './helpers/test-temp-directory.ts';
import { SaveTargetStore, AtomicSaveManager } from '../desktop/save-targets.js';
import { createMacroBatchSaveRequestHandler, createMacroBatchSaveService } from '../desktop/macro-batch-save.ts';
import { macroFileBatchOutputName } from '../src/common/editor/controller/effects/macro-file-batch-service.ts';
import { deferred } from './helpers/async-test-control.ts';

test('a batch folder grant mints targets as needed and never replaces an existing output', async t => {
	const directory = await createTestTempDirectory(t, 'macro-batch-');
	const owner = {}, targets = new SaveTargetStore(), saves = new AtomicSaveManager({ targets });
	t.after(async () => { await saves.dispose(); targets.dispose(); });
	const service = createMacroBatchSaveService({ targets, chooseDirectory: async () => directory });
	const batch = await service.select(owner, ['episode-processed.wav']); assert.ok(batch);
	const target = service.prepare(owner, batch.id, 0);
	const write = await saves.begin({ owner, targetId: target.id, size: 3 });
	await saves.writeChunk({ owner, writeId: write.writeId, offset: 0, bytes: Uint8Array.of(1, 2, 3) });
	await saves.finish(write.writeId, { owner });
	assert.deepEqual(await readFile(join(directory, batch.files[0])), Buffer.from([1, 2, 3]));
	const target2 = service.prepare(owner, batch.id, 0);
	const next = await saves.begin({ owner, targetId: target2.id, size: 1 });
	await saves.writeChunk({ owner, writeId: next.writeId, offset: 0, bytes: Uint8Array.of(9) });
	await assert.rejects(saves.finish(next.writeId, { owner }));
	assert.deepEqual(await readFile(join(directory, batch.files[0])), Buffer.from([1, 2, 3]));
	assert.deepEqual(await readdir(directory), [batch.files[0]]);
	service.release(owner, batch.id);
});

test('batch output grants reject traversal, foreign owners and revoked destinations', async t => {
	const directory = await createTestTempDirectory(t, 'macro-grant-');
	const targets = new SaveTargetStore(); t.after(() => targets.dispose());
	const owner = {}, service = createMacroBatchSaveService({ targets, chooseDirectory: async () => directory });
	await assert.rejects(service.select(owner, ['../escape.wav']));
	await assert.rejects(service.select(owner, ['episode\n.wav']));
	await writeFile(join(directory, 'episode.wav'), 'original');
	const batch = await service.select(owner, ['episode.wav', 'EPISODE.wav']); assert.ok(batch);
	assert.equal(new Set(batch.files.map(name => name.toLowerCase())).size, 2);
	assert.ok(batch.files.every(name => name !== 'episode.wav'));
	assert.throws(() => service.prepare({}, batch.id, 0), /grant/i);
	service.release(owner, batch.id);
	assert.throws(() => service.prepare(owner, batch.id, 0), /grant/i);
});

void test('a batch publishes the default output for a long multibyte input name', async t => {
	const directory = await createTestTempDirectory(t, 'macro-unicode-');
	const owner = {}, targets = new SaveTargetStore(), saves = new AtomicSaveManager({ targets });
	t.after(async () => { await saves.dispose(); targets.dispose(); });
	const inputName = `${'界'.repeat(83)}.wav`;
	const inputPath = join(directory, inputName);
	await writeFile(inputPath, 'original');
	const service = createMacroBatchSaveService({ targets, chooseDirectory: async () => directory });
	const folder = await service.select(owner);
	assert.ok(folder);
	t.after(() => { service.release(owner, folder.id); });
	const plan = await service.plan(owner, folder.id, [macroFileBatchOutputName(inputName, 'wav')]);
	const outputName = `${'界'.repeat(80)}-processed.wav`;
	assert.deepEqual(plan.files, [outputName]);
	const target = service.prepare(owner, folder.id, 0);
	const write = await saves.begin({ owner, targetId: target.id, size: 2 });
	await saves.writeChunk({ owner, writeId: write.writeId, offset: 0, bytes: Uint8Array.of(7, 9) });
	await saves.finish(write.writeId, { owner });
	assert.deepEqual(await readFile(join(directory, outputName)), Buffer.from([7, 9]));
	assert.equal(await readFile(inputPath, 'utf8'), 'original');
});

void test('batch collision numbering keeps an existing full-length Unicode name and plans both outputs', async t => {
	const directory = await createTestTempDirectory(t, 'macro-unicode-collision-');
	const owner = {}, targets = new SaveTargetStore();
	t.after(() => targets.dispose());
	const prefix = '界'.repeat(83);
	const existing = `${prefix}ab.wav`;
	await writeFile(join(directory, existing), 'keep');
	const service = createMacroBatchSaveService({ targets, chooseDirectory: async () => directory });
	const folder = await service.select(owner);
	assert.ok(folder);
	t.after(() => { service.release(owner, folder.id); });
	const plan = await service.plan(owner, folder.id, [existing, existing]);
	assert.deepEqual(plan.files, [`${prefix}-2.wav`, `${prefix}-3.wav`]);
	assert.equal(await readFile(join(directory, existing), 'utf8'), 'keep');
});

test('a chosen output folder displays its path and plans repeat runs without another picker', async t => {
	const directory = await createTestTempDirectory(t, 'macro-plan-');
	const owner = {}, targets = new SaveTargetStore(), saves = new AtomicSaveManager({ targets });
	t.after(async () => { await saves.dispose(); targets.dispose(); });
	let picks = 0;
	const service = createMacroBatchSaveService({ targets, chooseDirectory: async () => { picks++; return directory; } });
	const folder = await service.select(owner); assert.ok(folder);
	assert.equal(folder.displayPath, await realpath(directory));
	assert.deepEqual(folder.files, []);
	const first = await service.plan(owner, folder.id, ['episode.wav']);
	const target = service.prepare(owner, folder.id, 0);
	const write = await saves.begin({ owner, targetId: target.id, size: 1 });
	await saves.writeChunk({ owner, writeId: write.writeId, offset: 0, bytes: Uint8Array.of(7) });
	await saves.finish(write.writeId, { owner });
	const second = await service.plan(owner, folder.id, ['episode.wav', 'other.flac']);
	assert.deepEqual(first.files, ['episode.wav']);
	assert.deepEqual(second.files, ['episode-2.wav', 'other.flac']);
	assert.equal(picks, 1);
	await assert.rejects(service.plan({}, folder.id, ['escape.wav']), /grant/iu);
	await assert.rejects(service.plan(owner, folder.id, ['../escape.wav']));
	assert.deepEqual(await readFile(join(directory, 'episode.wav')), Buffer.from([7]));
	service.release(owner, folder.id);
});

test('replanning a selected folder revokes its earlier output targets', async t => {
	const directory = await createTestTempDirectory(t, 'macro-replan-');
	const owner = {}, targets = new SaveTargetStore(), saves = new AtomicSaveManager({ targets });
	t.after(async () => { await saves.dispose(); targets.dispose(); });
	const service = createMacroBatchSaveService({ targets, chooseDirectory: async () => directory });
	const folder = await service.select(owner, ['first.wav']); assert.ok(folder);
	const oldTarget = service.prepare(owner, folder.id, 0);
	const write = await saves.begin({ owner, targetId: oldTarget.id, size: 1 });
	await saves.writeChunk({ owner, writeId: write.writeId, offset: 0, bytes: Uint8Array.of(5) });
	await service.plan(owner, folder.id, ['second.wav']);
	await assert.rejects(saves.finish(write.writeId, { owner }));
	assert.deepEqual(await readdir(directory), []);
	service.release(owner, folder.id);
});

for (const change of ['replan', 'release']) test(`a macro save observes ${change} while checking its output folder`, { timeout: 5_000 }, async t => {
	const scratch = await createTestTempDirectory(t, 'macro-folder-race-');
	const directory = await realpath(scratch);
	const owner = {}, targets = new SaveTargetStore(), saves = new AtomicSaveManager({ targets });
	t.after(async () => { await saves.dispose(); targets.dispose(); });
	const service = createMacroBatchSaveService({ targets, chooseDirectory: async () => directory });
	const folder = await service.select(owner, ['first.wav']);
	assert.ok(folder);
	const target = service.prepare(owner, folder.id, 0);
	const write = await saves.begin({ owner, targetId: target.id, size: 2 });
	await saves.writeChunk({ owner, writeId: write.writeId, offset: 0, bytes: Uint8Array.of(1, 2) });

	const checked = deferred<void>();
	const resume = deferred<void>();
	const lstat = filesystem.lstat;
	let paused = false;
	const probe = t.mock.method(filesystem, 'lstat', async (...args: Parameters<typeof lstat>) => {
		const result = await lstat(...args);
		if (args[0] === directory && !paused) {
			paused = true;
			checked.resolve();
			await resume.promise;
		}
		return result;
	});
	syncBuiltinESMExports();
	const settlement = saves.finish(write.writeId, { owner }).then(() => null, (error: unknown) => error);
	try {
		await checked.promise;
		if (change === 'replan') await service.plan(owner, folder.id, ['second.wav']);
		else assert.equal(service.release(owner, folder.id), true);
	} finally {
		resume.resolve();
		probe.mock.restore();
		syncBuiltinESMExports();
	}
	const error: unknown = await settlement;
	assert.deepEqual(await readdir(directory), []);
	assert.ok(error instanceof Error && error.cause instanceof Error && /macro output folder grant/u.test(error.cause.message));
	const current = change === 'replan' ? folder : await service.select(owner, ['second.wav']);
	assert.ok(current);
	const next = service.prepare(owner, current.id, 0);
	const nextWrite = await saves.begin({ owner, targetId: next.id, size: 1 });
	await saves.writeChunk({ owner, writeId: nextWrite.writeId, offset: 0, bytes: Uint8Array.of(3) });
	assert.deepEqual(await saves.finish(nextWrite.writeId, { owner }), { byteLength: 1 });
	assert.deepEqual(await readdir(directory), ['second.wav']);
	assert.deepEqual(await readFile(join(directory, 'second.wav')), Buffer.from([3]));
	assert.equal(service.release(owner, current.id), true);
});

test('the batch IPC plans files only through a selected folder capability', async t => {
	const directory = await createTestTempDirectory(t, 'macro-folder-ipc-');
	const owner = {}, targets = new SaveTargetStore(); t.after(() => targets.dispose());
	const request = createMacroBatchSaveRequestHandler({ targets, chooseDirectory: async () => directory });
	const folder = await request(owner, { kind: 'macro-file-folder' }) as { readonly id: string; readonly displayPath: string };
	assert.equal(folder.displayPath, await realpath(directory));
	const plan = await request(owner, { kind: 'macro-file-plan', batchId: folder.id, suggestedNames: ['episode.wav'] }) as { readonly files: readonly string[] };
	assert.deepEqual(plan.files, ['episode.wav']);
	await assert.rejects(async () => await request({}, { kind: 'macro-file-plan', batchId: folder.id, suggestedNames: ['episode.wav'] }), /grant/iu);
	assert.throws(() => request(owner, { kind: 'macro-file-plan', batchId: folder.id, suggestedNames: ['episode.wav'], displayPath: '/unselected' }), /fields/iu);
	request(owner, { kind: 'macro-file-release', batchId: folder.id });
});
