/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import type { BigIntStatsFs, PathLike, StatFsOptions, StatsFs } from 'node:fs';
import { readFile, readdir, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AtomicSaveManager, SaveTargetStore } from '../desktop/save-targets.js';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { initializeAup4Database, prepareAup4PortableExport, readAup4SampleBlock } from '../src/common/editor/aup4-database.js';
import { saveAup3Result, saveAup4Result } from '../src/common/editor/aup4-client.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import { portableLimit } from '../src/common/editor/aup4-worker-values.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import type { AudacityProjectGeneration, NativeProjectDocument } from '../src/common/editor/controller/document/native-project-types.ts';
import { createStorageCapacityService } from '../src/common/editor/controller/shared/storage-capacity-service.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { SQL } from './helpers/aup4-database-harness.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { allocateTestTempDirectory } from './helpers/test-temp-directory.ts';

const memoryLimit = 64 * 1024 * 1024;
const samples = Float32Array.of(.25, -.5, .75);

function fullDisk(path: PathLike, options?: StatFsOptions & { bigint?: false }): Promise<StatsFs>;
function fullDisk(path: PathLike, options: StatFsOptions & { bigint: true }): Promise<BigIntStatsFs>;
function fullDisk(path: PathLike, options?: StatFsOptions): Promise<StatsFs | BigIntStatsFs>;
async function fullDisk(path: PathLike, options?: StatFsOptions): Promise<StatsFs | BigIntStatsFs> {
	if (options?.bigint) return { ...await statfs(path, { bigint: true }), bavail: 0n };
	return { ...await statfs(path), bavail: 0 };
}

async function setup(context: TestContext, generation: AudacityProjectGeneration, options: {
	readonly free?: number; readonly opfs?: boolean; readonly backend?: string; readonly desktop?: boolean;
	readonly oversized?: boolean; readonly oversizedOutput?: boolean; readonly fullDestination?: boolean; readonly wrongReceipt?: boolean;
} = {}) {
	const { free = 0, opfs = false, desktop = true, oversized, oversizedOutput, fullDestination, wrongReceipt } = options;
	const directory = await allocateTestTempDirectory('soundscaper-portable-memory-save-');
	const targets = new SaveTargetStore();
	const saves = new AtomicSaveManager({ targets, statfsImpl: fullDestination ? fullDisk : statfs });
	const owner = {};
	const database = new SQL.Database();
	const calls: string[] = [];
	let confirmedLargerOutput = false;
	context.after(async () => { database.close(); await saves.dispose(); targets.dispose(); await rm(directory, { recursive: true, force: true }); });
	const chooseSaveTarget = ({ suggestedName, purpose }: { readonly suggestedName: string; readonly purpose: string }) => {
		calls.push('choose');
		return targets.registerPath(join(directory, suggestedName), { purpose, owner });
	};
	const service = createAudioEditorFileService({ bridge: desktop ? {
		chooseSaveTarget,
		beginWrite: (request: Parameters<AtomicSaveManager['begin']>[0]) => saves.begin({ ...request, owner }),
		writeChunk: (request: Parameters<AtomicSaveManager['writeChunk']>[0]) => saves.writeChunk({ ...request, owner }),
		finishWrite: (writeId: string) => { calls.push('finish'); return saves.finish(writeId, { owner }); },
		abortWrite: (writeId: string) => saves.abort(writeId, { owner }),
	} : null });
	const frameCount = oversized ? 17_000_000 : samples.length;
	const project = createSoundscaperProject({ id: 'memory-save', title: 'Pressure',
		sources: [{ id: 'existing', kind: 'audio', frameCount, sampleRate: 48_000, channelCount: 1 }],
		clips: [{ id: 'clip', sourceId: 'existing', durationFrames: frameCount }],
		tracks: [{ id: 'track', type: 'audio', clipIds: ['clip'] }] });
	const entry = { projectId: 'memory-writer', database, pool: null, targetGeneration: generation, boundedMemory: false };
	const writer = createAup4SnapshotWrites({ requireWritableProject: () => entry });
	const workerContext = { id: 'save', checkCancelled() {}, progress() {} };
	const validate = generation === 'aup3' ? prepareAup3PortableExport : prepareAup4PortableExport;
	const estimateStorage = async () => ({ usage: 128 * 1024 * 1024 - free, quota: 128 * 1024 * 1024 });
	const capacity = createStorageCapacityService({ estimateStorage, isInactive: () => false, setSnapshot() {}, publish() {}, copy: {
		insufficientStorage: 'Not enough local storage for {operation}.', formatBytes: String, storageOperationExport: 'export',
		storageOperationRecording: 'recording', storageOperationEffect: 'effect', storageOperationImport: 'import', storageOperationProject: 'project',
	} });
	const defaults = createFixture().runtime;
	const fixture = createFixture({ getProject: () => project as NativeProjectDocument,
		store: { ...defaults.store, estimateStorage }, fileService: service,
		preflightStorage: capacity.preflightStorage, estimateStorageForPreflight: capacity.estimateStorageForPreflight,
		loadStoredSourceChannels: async () => [samples], saveAup3Result, saveAup4Result,
		confirmFileSizeWarning: async () => { confirmedLargerOutput = true; return true; },
		createAup4Client: () => ({ ...defaults.createAup4Client({}),
			initialize: async () => ({ opfs, backend: opfs ? 'opfs-sahpool' : 'memory' }),
			create: (projectId, request) => {
				entry.boundedMemory = request !== undefined && 'boundedMemory' in request && request.boundedMemory === true;
				calls.push(entry.boundedMemory ? 'create bounded memory' : 'create');
				(generation === 'aup3' ? initializeAup3Database : initializeAup4Database)(database);
				return { projectId: wrongReceipt ? 'different-writer' : projectId, targetGeneration: generation,
					backend: options.backend ?? (entry.boundedMemory || !opfs ? 'memory' : 'opfs-sahpool'), boundedMemory: entry.boundedMemory };
			},
			writeSnapshot: async (_id, current, sources, portable) => {
				calls.push('snapshot');
				if (oversizedOutput) throw Object.assign(new Error('Memory snapshot limit exceeded.'), {
					code: 'PROJECT_TOO_LARGE', details: { phase: 'preflight', size: memoryLimit + 1, limit: memoryLimit },
				});
				const request = writer.begin({ projectId: entry.projectId, project: current, autosave: false, ...portable }, workerContext);
				const binding = { projectId: entry.projectId, snapshotId: request.snapshotId };
				for await (const source of sources) writer.appendSource({ ...binding, source }, workerContext);
				return writer.finalize(binding, workerContext);
			},
			export: async () => ({ bytes: database.export(), validation: { ...validate(database) } }),
			delete: async () => { calls.push('cleanup'); },
		}) });
	fixture.replaceProject(project.id);
	const controller = createNativeProjectService(fixture.runtime);
	context.after(async () => { await controller.dispose(); });
	const save = generation === 'aup3' ? controller.saveAup3 : controller.saveAup4;
	return { save, directory, calls, validate, confirmed: () => confirmedLargerOutput };
}

for (const generation of ['aup3', 'aup4'] as const) test(`native ${generation} writes exact audio with a bounded memory database under origin pressure`, async context => {
	for (const [free, opfs] of [[0, false], [64, false], [0, true], [64, true], [64 * 1024 * 1024, true]] as const) await context.test(`${free} origin bytes, OPFS ${opfs}`, async subcontext => {
		const fixture = await setup(subcontext, generation, { free, opfs });
		const result = await fixture.save();
		assert.ok(!('cancelled' in result));
		assert.equal(result.method, 'desktop');
		assert.equal(fixture.confirmed(), false);
		assert.deepEqual(fixture.calls, ['choose', free < memoryLimit ? 'create bounded memory' : 'create', 'snapshot', 'finish', 'cleanup']);
		const database = new SQL.Database(await readFile(join(fixture.directory, `Pressure.${generation}`)));
		try {
			const validation = fixture.validate(database);
			assert.ok(validation.document);
			const decoded = await decodeAudacityProjectTree(validation.document.root, (id: number) => readAup4SampleBlock(database, id), { sourceGeneration: generation });
			assert.deepEqual(decoded.sources[0]?.channels?.[0], samples);
		} finally { database.close(); }
	});
});

test('a deliberately bounded memory worker never accepts a size approval above its ceiling', () => {
	assert.equal(portableLimit({ maxBytes: memoryLimit + 4096, fileSizeWarningApproved: true }, false, true), memoryLimit);
});

test('bounded Audacity memory delivery still requires capacity on the native destination', async context => {
	const fixture = await setup(context, 'aup4', { fullDestination: true });
	await assert.rejects(fixture.save(), /Available disk space is below the aggregate admitted save capacity/u);
	assert.deepEqual(fixture.calls, ['choose', 'create bounded memory', 'snapshot', 'cleanup']);
	assert.deepEqual(await readdir(fixture.directory), []);
});

for (const variant of ['OPFS browser', 'browser', 'unconfirmed memory', 'wrong receipt', 'oversized project', 'oversized output'] as const) {
	test(`Audacity memory delivery keeps its authority and capacity boundary (${variant})`, async context => {
		const browser = variant === 'OPFS browser' || variant === 'browser';
		const fixture = await setup(context, 'aup4', { opfs: variant === 'OPFS browser', desktop: !browser,
			backend: variant === 'unconfirmed memory' ? 'unknown' : undefined,
			wrongReceipt: variant === 'wrong receipt', oversized: variant === 'oversized project', oversizedOutput: variant === 'oversized output' });
		await assert.rejects(fixture.save({ useFileSystemAccess: false }),
			variant === 'oversized output' ? /Memory snapshot limit exceeded/u : /Not enough local storage for export/u);
		assert.equal(fixture.confirmed(), false);
		assert.deepEqual(await readdir(fixture.directory), []);
		assert.deepEqual(fixture.calls, browser ? [] : variant === 'oversized output' ? ['choose', 'create bounded memory', 'snapshot', 'cleanup']
			: variant === 'unconfirmed memory' || variant === 'wrong receipt' ? ['choose', 'create bounded memory', 'cleanup'] : ['choose']);
	});
}
