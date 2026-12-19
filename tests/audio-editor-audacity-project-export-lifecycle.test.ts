/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { initializeAup4Database, prepareAup4PortableExport, readAup4SampleBlock } from '../src/common/editor/aup4-database.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import type { NativeProjectDocument } from '../src/common/editor/controller/document/native-project-types.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { SQL } from './helpers/aup4-database-harness.js';
import { createFixture, project } from './helpers/native-project-service-fixture.ts';

test('Audacity project export keeps the authoritative project dirty and threads task cancellation', async () => {
	const signals: AbortSignal[] = [];
	const snapshot = projectWithAudio();
	const report = {
		schemaVersion: 1, format: 'audacity-project', targetGeneration: 'aup3', direction: 'save',
		items: [], counts: { preserved: 0, converted: 0, missing: 0, omitted: 0 },
	};
	const fixture = createFixture({
		getProject: () => snapshot,
		createAup4Client: () => ({
			initialize: async () => ({ opfs: false }),
			create: async (_projectId, options) => { signals.push(options?.signal as AbortSignal); },
			openFile: async () => ({ readOnly: false }),
			decode: async () => ({ project: snapshot, sources: [] }),
			writeSnapshot: async (_projectId, _project, _sources, options) => {
				signals.push(options.signal as AbortSignal);
				return { compatibilityReport: report };
			},
			commit: async (_projectId, options) => { signals.push(options?.signal as AbortSignal); },
			export: async (_projectId, options) => {
				signals.push(options.signal as AbortSignal);
				return { bytes: Uint8Array.of(1), validation: {}, compatibilityReport: report };
			},
			inspect: async () => ({}),
			delete: async () => undefined,
		}),
		saveAup3Result: async (_result, options) => {
			signals.push(options.signal as AbortSignal);
			return { fileName: 'project.aup3', size: 1 };
		},
	});
	fixture.state.saveState = 'dirty';
	const result = await createNativeProjectService(fixture.runtime).saveAup3({ useFileSystemAccess: false });

	assert.equal('cancelled' in result, false);
	assert.equal(fixture.state.saveState, 'dirty');
	assert.equal(signals.length, 5);
	assert.ok(signals[0] instanceof AbortSignal);
	assert.ok(signals.every((signal) => signal === signals[0]));
});

test('cancelled final AUP3 publication does not record a report or success', async () => {
	const snapshot = projectWithAudio();
	const report = {
		schemaVersion: 1, format: 'audacity-project', targetGeneration: 'aup3', direction: 'save',
		items: [], counts: { preserved: 0, converted: 0, missing: 0, omitted: 0 },
	};
	const fixture = createFixture({
		getProject: () => snapshot,
		createAup4Client: () => ({
			initialize: async () => ({ opfs: false }),
			create: async () => undefined,
			openFile: async () => ({ readOnly: false }),
			decode: async () => ({ project: snapshot, sources: [] }),
			writeSnapshot: async () => ({ compatibilityReport: report }),
			commit: async () => undefined,
			export: async () => ({ bytes: Uint8Array.of(1), validation: {}, compatibilityReport: report }),
			inspect: async () => ({}),
			delete: async () => undefined,
		}),
		saveAup3Result: async () => ({ cancelled: true }),
	});
	fixture.state.saveState = 'dirty';
	const result = await createNativeProjectService(fixture.runtime).saveAup3({ useFileSystemAccess: false });

	assert.deepEqual(result, { cancelled: true });
	assert.equal(fixture.state.saveState, 'dirty');
	assert.deepEqual(fixture.metadata.get(snapshot.id), {});
	assert.equal(fixture.statuses.some(({ message }) => message === 'AUP3 saved.'), false);
});

const historicalMissingAudioReport = { direction: 'open', items: [{ code: 'MISSING_LOCAL_AUDIO', disposition: 'missing', data: { blockId: 7 } }] };

for (const generation of ['aup3', 'aup4'] as const) {
	for (const replacementPresent of [true, false]) test(`${generation} delivers a valid project after the missing audio was ${replacementPresent ? 'reassigned' : 'removed'}`, async () => {
		const missing = createAudioSource({ id: 'offline', frameCount: 6, channelCount: 1, sampleRate: 48_000 });
		const replacement = createAudioSource({ id: 'replacement', frameCount: 6, channelCount: 1, sampleRate: 48_000 });
		const clip = createAudioClip({ id: 'take', sourceId: replacement.id, timelineStartFrame: 48_000,
			sourceStartFrame: 2, durationFrames: 3, sourceDurationFrames: 3, trimStartFrames: 2, trimEndFrames: 1 });
		const snapshot = createCurrentAudioEditorProject({ id: 'project-a', sampleRate: 48_000,
			sources: replacementPresent ? [missing, replacement] : [missing], clips: replacementPresent ? [clip] : [],
			tracks: [createAudioTrack({ id: 'track', clipIds: replacementPresent ? [clip.id] : [] })] });
		const database = new SQL.Database();
		try {
			if (generation === 'aup3') initializeAup3Database(database);
			else initializeAup4Database(database);
			const entry = { projectId: 'native', database, pool: null, targetGeneration: generation };
			const snapshots = createAup4SnapshotWrites({ requireWritableProject: () => entry });
			const context = { id: 'save', checkCancelled() {}, progress() {} };
			const fixture = createFixture({ getProject: () => snapshot as unknown as NativeProjectDocument,
				hasMissingTimelineSources: current => current?.clips.some(item => item.sourceId === missing.id) ?? false,
				loadStoredSourceChannels: async (_store, source) => {
					assert.equal(source.id, replacement.id);
					return [Float32Array.of(.125, -.125, .25, -.25, .5, -.5)];
				},
				createAup4Client: () => ({ ...createFixture().runtime.createAup4Client({}),
					writeSnapshot: async (_id, current, sources) => {
						const { snapshotId } = snapshots.begin({ projectId: entry.projectId, project: current, autosave: false }, context);
						for await (const source of sources) snapshots.appendSource({ projectId: entry.projectId, snapshotId, source }, context);
						return snapshots.finalize({ projectId: entry.projectId, snapshotId }, context);
					},
					export: async () => {
						const validation = generation === 'aup3' ? prepareAup3PortableExport(database) : prepareAup4PortableExport(database);
						assert.ok(validation.document);
						const decoded = await decodeAudacityProjectTree(validation.document.root, (id: number) => readAup4SampleBlock(database, id), {
							projectId: 'reopened', sourceGeneration: generation,
						});
						assert.deepEqual(decoded.project.clips.map(({ timelineStartFrame, sourceStartFrame, durationFrames }) =>
							[timelineStartFrame, sourceStartFrame, durationFrames]), replacementPresent ? [[48_000, 2, 3]] : []);
						assert.deepEqual(decoded.sources.flatMap(source => {
							assert.ok(source.channels);
							return source.channels.map(pcm => Array.from(pcm));
						}),
							replacementPresent ? [[.125, -.125, .25, -.25, .5, -.5]] : []);
						return { bytes: database.export(), validation: { ...validation } };
					},
				}),
			});
			fixture.runtime.updateProjectMetadata(snapshot.id, { aup4CompatibilityReport: historicalMissingAudioReport });
			const service = createNativeProjectService(fixture.runtime);
			const result = generation === 'aup3' ? await service.saveAup3({ useFileSystemAccess: false })
				: await service.saveAup4({ useFileSystemAccess: false });
			assert.ok(!('cancelled' in result));
			const { fileName } = result;
			assert.ok(typeof fileName === 'string');
			assert.match(fileName, new RegExp(`\\.${generation}$`, 'u'));
		} finally { database.close(); }
	});

	test(`${generation} retries currently referenced offline audio before blocking delivery`, async () => {
		const snapshot = projectWithAudio();
		const attempts: string[][] = [];
		const fixture = createFixture({ getProject: () => snapshot,
			hasMissingTimelineSources: () => true,
			recoverOfflineTimelineSources: async (_signal, sourceIds) => { attempts.push([...sourceIds]); },
			createAup4Client: () => assert.fail('The writer cannot begin with a still-unavailable source.'),
		});
		fixture.runtime.updateProjectMetadata(snapshot.id, { aup4CompatibilityReport: historicalMissingAudioReport });
		const service = createNativeProjectService(fixture.runtime);
		const saving = generation === 'aup3' ? service.saveAup3({ useFileSystemAccess: false }) : service.saveAup4({ useFileSystemAccess: false });
		await assert.rejects(saving, /Missing sources/u);
		assert.deepEqual(attempts, [['source']]);
	});
}

function projectWithAudio(): NativeProjectDocument {
	return {
		...project(),
		sources: [{
			kind: 'audio', id: 'source', storageKey: 'source', name: 'Audio', mimeType: 'audio/wav',
			frameCount: 1, channelCount: 1, sampleRate: 48_000,
		}],
		clips: [{ id: 'clip', kind: 'audio', sourceId: 'source' }],
	};
}
