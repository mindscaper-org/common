/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { EDITOR_PROJECT_TASK_SCOPE } from '../src/common/editor/controller/shared/lifecycle.ts';
import { readDawprojectArchive } from '../src/common/editor/dawproject-archive.ts';
import { dawprojectMediaReferences, parseDawprojectDocument } from '../src/common/editor/dawproject-import.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { deferred } from './helpers/async-test-control.ts';
import { assertPcmChannelsEqual } from './helpers/assert-pcm-samples.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { readWavePcm } from './helpers/read-wave-pcm.ts';

const pcm = new Map([
	['healthy', Float32Array.of(.25, .125, -.125, -.25)],
	['original', Float32Array.of(-.5, .5, -.75, .75)],
]);

function timeline() {
	const sources = [...pcm.keys(), 'unused'].map(id => ({
		id, name: `${id}.wav`, storageKey: id, mimeType: 'audio/wav', sampleRate: 48_000, channelCount: 1, frameCount: 4,
	}));
	const clips = sources.map(({ id }, index) => ({
		id: `${id}-clip`, sourceId: id, title: id, timelineStartFrame: index * 12_000,
		durationFrames: 4, sourceStartFrame: 0, sourceDurationFrames: 4,
	}));
	return createCurrentAudioEditorProject({ id: 'project-a', title: 'Source recovery', sampleRate: 48_000, sources, clips,
		tracks: [
			{ id: 'track', type: 'audio', name: 'Audio', clipIds: ['healthy-clip', 'original-clip'] },
			{ id: 'other-track', type: 'audio', name: 'Other audio', clipIds: ['unused-clip'] },
		],
		primarySequenceId: 'main', sequences: [{ id: 'main', trackIds: ['track'] }, { id: 'other', trackIds: ['other-track'] }],
	});
}

for (const outcome of ['restored', 'offline', 'cancelled'] as const) test(`DAWproject saves the arranged media when source recovery is ${outcome}`, async () => {
	const snapshot = timeline();
	const missingIds = new Set(['original', 'unused']);
	const started = deferred<AbortSignal>(), settle = deferred<void>();
	const events: string[] = [];
	let archiveBlob: Blob | undefined;
	const fixture = createFixture({
		getProject: () => snapshot,
		hasMissingTimelineSources: project => project.clips.some(clip => missingIds.has(clip.sourceId)),
		recoverOfflineTimelineSources: async (signal, ids) => {
			assert.deepEqual([...ids], ['original']);
			events.push('recover');
			started.resolve(signal);
			await settle.promise;
			if (outcome !== 'offline') missingIds.delete('original');
		},
		fileService: {
			isDesktop: false,
			chooseSaveTarget: async () => ({ browserDownload: true }),
			prepareSave: async request => {
				events.push('destination');
				assert.equal(request.signal, await started.promise);
				return { mode: 'blob', fileName: request.suggestedName, target: { browserDownload: true } };
			},
			saveFile: async request => {
				assert.equal(request.suggestedName, 'Exported.dawproject');
				archiveBlob = request.blob;
				return { fileName: 'Selected.dawproject', size: request.blob.size };
			},
		},
		loadStoredSourceChannels: async (_store, source) => {
			assert.ok(!missingIds.has(source.id));
			events.push(source.id);
			return [pcm.get(source.id)!];
		},
	});
	const service = createNativeProjectService(fixture.runtime);
	const saving = service.saveDawproject({ fileName: 'Exported' });
	const signal = await Promise.race([started.promise, saving.then(() => assert.fail('The save skipped source recovery'))]);
	assert.deepEqual(events, ['recover']);
	if (outcome === 'cancelled') {
		fixture.lifetime.cancelScope(EDITOR_PROJECT_TASK_SCOPE);
		assert.equal(signal.aborted, true);
		settle.resolve();
		await assert.rejects(saving, { name: 'AbortError' });
		assert.deepEqual(events, ['recover']);
		return;
	}
	settle.resolve();
	const result = await saving;
	assert.equal(result.fileName, 'Selected.dawproject');
	assert.deepEqual(events, ['recover', 'destination', 'healthy', ...(outcome === 'restored' ? ['original'] : [])]);
	assert.ok(archiveBlob);
	const archive = await readDawprojectArchive(archiveBlob);
	try {
		const references = dawprojectMediaReferences(parseDawprojectDocument(archive.projectXml));
		assert.equal(references.length, 2);
		for (const [index, reference] of references.entries()) {
			if (index === 1 && outcome === 'offline') {
				assert.equal(reference.external, true);
				assert.match(reference.path, /^offline-audio\/[^/]+\.wav$/u);
				assert.equal(archive.entryNames.includes(reference.path), false);
				continue;
			}
			assert.equal(reference.external, false);
			const media = await archive.readEntry(reference.path);
			assert.ok(media);
			assertPcmChannelsEqual(readWavePcm(new Uint8Array(await media.arrayBuffer())).channels,
				[pcm.get(index === 0 ? 'healthy' : 'original')!], reference.path);
		}
	} finally { await archive.close(); }
	const report = result.report as { items: readonly Readonly<{ code: string; scope: { id?: string } }>[] };
	assert.deepEqual(report.items.filter(item => item.code === 'dawproject.audio-offline').map(item => item.scope.id),
		outcome === 'offline' ? ['original'] : []);
});

for (const timing of ['after-picker', 'during-commit', 'during-cleanup'] as const) test(`DAWproject destination ownership settles correctly ${timing}`, async () => {
	const writeFailure = new Error('writer refused the archive');
	const cleanupFailure = new Error('could not release the destination');
	let writes = 0, aborts = 0;
	let active = createCurrentAudioEditorProject({ id: 'project-a', sampleRate: 48_000 });
	const fixture = createFixture({
		getProject: () => active,
		fileService: {
			isDesktop: true,
			chooseSaveTarget: async () => null,
			prepareSave: async () => {
				if (timing === 'after-picker') replaceProject();
				return {
					mode: 'stream', bytesWritten: () => writes,
					createWritable: async () => {
						if (timing === 'during-cleanup') throw writeFailure;
						return new WritableStream<Uint8Array>({ write: bytes => { writes += bytes.byteLength; } });
					},
					commit: async () => {
						assert.ok(writes > 0);
						replaceProject();
						return { fileName: 'Committed.dawproject', size: writes };
					},
					abort: async error => {
						aborts++;
						if (timing === 'during-cleanup') { assert.equal(error, writeFailure); throw cleanupFailure; }
					},
				};
			},
			saveFile: async () => assert.fail('A direct save should not assemble a browser download'),
		},
	});
	function replaceProject() {
		active = createCurrentAudioEditorProject({ id: 'replacement', sampleRate: 48_000 });
		fixture.replaceProject(active.id);
	}
	const saving = createNativeProjectService(fixture.runtime).saveDawproject();
	if (timing === 'after-picker') {
		await assert.rejects(saving, { name: 'AbortError' });
		assert.equal(writes, 0);
		assert.equal(aborts, 1);
	} else if (timing === 'during-cleanup') {
		await assert.rejects(saving, (error: unknown) => {
			assert.ok(error instanceof AggregateError);
			assert.deepEqual(error.errors, [writeFailure, cleanupFailure]);
			return true;
		});
		assert.equal(aborts, 1);
	} else {
		assert.equal((await saving).fileName, 'Committed.dawproject');
		assert.equal(aborts, 0);
		assert.ok(!fixture.statuses.some(status => status.message === 'DAWproject exported.'));
	}
});
