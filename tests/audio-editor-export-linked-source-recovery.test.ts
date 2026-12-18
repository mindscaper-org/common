/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createEditorExportService } from '../src/common/editor/controller/export/internal/export-service.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { deferred } from './helpers/async-test-control.ts';
import { createFixture } from './helpers/export-service-fixture.ts';

function sourceFixture() {
	const fixture = createFixture();
	const clips = [0, 48_000].map((timelineStartFrame, index) => createAudioClip({
		id: `clip-${index}`, sourceId: `source-${index}`, timelineStartFrame, durationFrames: 4800,
	}));
	const project = createSoundscaperProject({
		id: 'project', sampleRate: 48_000, clips,
		sources: clips.map(({ sourceId }) => createAudioSource({ id: sourceId, sampleRate: 48_000, channelCount: 1, frameCount: 4800 })),
		tracks: [createAudioTrack({ id: 'voice', clipIds: clips.map(({ id }) => id) })],
	});
	const missing = new Set(project.sources.map(source => source.id));
	return {
		...fixture,
		missing,
		runtime: {
			...fixture.runtime,
			getProject: () => project,
			hasMissingTimelineSources: (inventory: { clips: readonly { sourceId: string }[] }) => (
				inventory.clips.some(clip => missing.has(clip.sourceId))
			),
		},
	};
}

const range = { startFrame: 0, endFrame: 4800 };

for (const mode of ['file', 'plan'] as const) {
	test(`audio export ${mode} retries only the projected source inventory`, async () => {
		const fixture = sourceFixture();
		const probes: string[][] = [];
		const service = createEditorExportService({
			...fixture.runtime,
			recoverOfflineTimelineSources: async (_signal: AbortSignal, sourceIds: ReadonlySet<string>) => {
				assert.equal(fixture.downloads.length, 0);
				probes.push([...sourceIds]);
				for (const sourceId of sourceIds) fixture.missing.delete(sourceId);
			},
		});
		const settings = { format: 'wav', range };
		if (mode === 'file') assert.equal((await service.handleExportAction('start', settings)).fileName, 'mix.wav');
		else {
			const plan = await service.derivePersistentAudioDeliveryPlan(settings);
			assert.deepEqual(plan.settings.range, range);
			assert.equal(fixture.downloads.length, 0);
		}
		assert.deepEqual(probes, [['source-0']]);
		assert.deepEqual([...fixture.missing], ['source-1']);
	});
}

test('canceling an export that is recovering a source leaves its destination untouched', async () => {
	const fixture = sourceFixture();
	const entered = deferred<AbortSignal>(), release = deferred<void>();
	const service = createEditorExportService({
		...fixture.runtime,
		recoverOfflineTimelineSources: async (signal: AbortSignal) => {
			entered.resolve(signal);
			await release.promise;
			fixture.missing.clear();
		},
	});
	const result = Promise.allSettled([service.handleExportAction('start', { format: 'wav', range })]);
	const signal = await Promise.race([entered.promise, result.then(() => assert.fail('Export never reached source recovery.'))]);
	await service.handleExportAction('cancel');
	assert.equal(signal.aborted, true);
	release.resolve();
	assert.deepEqual(await result, [{ status: 'fulfilled', value: undefined }]);
	assert.equal(fixture.downloads.length, 0);
	assert.equal(fixture.state.exportAbort, null);
	assert.equal(service.persistentAudioDeliveryAvailable(), true);
});

test('failed capture of live state wakes a delivery waiting for export ownership', async () => {
	const fixture = createFixture();
	const capture = deferred<void>();
	const failure = new Error('plugin capture failed');
	const service = createEditorExportService({
		...fixture.runtime,
		prepareProjectForExport: () => capture.promise,
	});
	const exporting = assert.rejects(service.handleExportAction('start', { format: 'wav' }), failure);
	const available = service.whenPersistentAudioDeliveryAvailable();
	capture.reject(failure);
	await exporting;
	assert.equal(await Promise.race([available.then(() => true), setImmediate(false)]), true);
});

test('a failed export progress setup still publishes and releases ownership', async () => {
	const fixture = createFixture();
	const failure = new Error('progress setup failed');
	let begins = 0;
	const service = createEditorExportService({
		...fixture.runtime,
		taskProgress: { begin() { if (++begins === 1) throw failure; return null; } },
	});
	assert.equal((await service.handleExportAction('start', { format: 'wav' })).fileName, 'mix.wav');
	assert.deepEqual(fixture.errors, []);
	assert.equal(fixture.state.exportAbort, null);
	assert.equal(service.persistentAudioDeliveryAvailable(), true);
	assert.equal((await service.handleExportAction('start', { format: 'wav' })).fileName, 'mix.wav');
});

test('export progress cleanup cannot keep the export task or its ownership alive', async () => {
	const fixture = createFixture();
	const failure = new Error('progress cleanup failed');
	let begins = 0;
	const service = createEditorExportService({
		...fixture.runtime,
		taskProgress: {
			begin() {
				if (++begins > 1) return null;
				return { setPhase() {}, setCancellation() {}, update() {}, finish() { throw failure; } };
			},
		},
	});
	assert.equal((await service.handleExportAction('start', { format: 'wav' })).fileName, 'mix.wav');
	assert.ok(fixture.calls.includes('finish-task'));
	assert.equal(fixture.state.exportAbort, null);
	assert.equal(service.persistentAudioDeliveryAvailable(), true);
	assert.equal((await service.handleExportAction('start', { format: 'wav' })).fileName, 'mix.wav');
});

test('failed export activation rolls back its task before the next request', async () => {
	const fixture = createFixture();
	const failure = new Error('export activation failed');
	let activations = 0;
	const service = createEditorExportService({
		...fixture.runtime,
		toggleExport(active: boolean) {
			if (active && ++activations === 1) throw failure;
		},
	});
	await assert.rejects(service.handleExportAction('start', { format: 'wav' }), failure);
	assert.ok(fixture.calls.includes('finish-task'));
	assert.equal(fixture.state.exportAbort, null);
	assert.equal(service.persistentAudioDeliveryAvailable(), true);
	assert.equal((await service.handleExportAction('start', { format: 'wav' })).fileName, 'mix.wav');
});
