/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { isExpectedWorkspaceCancellation } from '../src/common/editor/ui/workspace/scape-open-decision-continuation.ts';
import { createSoundscaperProjectStore } from '../src/soundscaper/editor-project-store.ts';
import { deferred, waitFor } from './helpers/async-test-control.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

for (const switchProject of [false, true]) test(`OTIO export waiting for a MIDI edit ${switchProject ? 'retires when File New begins' : 'uses the edited source'}`, async context => {
	const entered = deferred<void>();
	const release = deferred<void>();
	const store = createSoundscaperProjectStore({ indexedDB: createInstrumentedIndexedDB(), preferOpfs: false });
	let hold = false;
	const writeMidiSource = store.writeMidiSource.bind(store);
	context.mock.method(store, 'writeMidiSource', async (...args: Parameters<typeof writeMidiSource>) => {
		if (hold) {
			entered.resolve();
			await release.promise;
		}
		return await writeMidiSource(...args);
	});
	const deliveries: string[] = [];
	const fileService = {
		...createAudioEditorFileService({ bridge: null, document: null, scope: {} }),
		async saveFile(request: unknown = {}) {
			assert.ok(request && typeof request === 'object');
			const blob: unknown = Reflect.get(request, 'blob');
			const fileName: unknown = Reflect.get(request, 'suggestedName');
			assert.ok(blob instanceof Blob && typeof fileName === 'string');
			deliveries.push(await blob.text());
			return { method: 'download' as const, fileName, size: blob.size };
		},
	};
	const { controller } = await controllerSession(context, { store, fileService });
	const initial = controller.project;
	assert.ok(initial);
	const { clipId } = await controller.actions.midi.addTrack();
	await controller.actions.midi.addNote(clipId, { id: 'note', pitch: 60, velocity: 100, channel: 0, startFrame: 0, durationFrames: 2000 });
	const origin = controller.captureProjectGeneration();
	hold = true;
	const editing = controller.actions.midi.updateNote(clipId, 'note', { pitch: 63 });
	const observedEdit = Promise.allSettled([editing]);
	await Promise.race([entered.promise, editing.then(() => assert.fail('The MIDI edit must still be waiting for storage.'))]);
	const exporting = Promise.allSettled([controller.actions.export.exportOtio()]);
	const switching = switchProject ? Promise.allSettled([controller.actions.project.create({ title: 'New edit' })]) : null;
	try {
		if (switchProject) {
			await waitFor(() => {
				try {
					controller.assertProjectGeneration(origin);
					return false;
				} catch (error) {
					if (isExpectedWorkspaceCancellation(error)) return true;
					throw error;
				}
			}, 'File New retires the origin while MIDI storage is held', { turns: 100, delayMs: 8 });
			assert.equal(controller.project?.id, initial.id, 'the old document is still displayed during activation');
		}
	} finally { release.resolve(); }
	const [[edit], [exported], switched] = await Promise.all([observedEdit, exporting, switching]);
	if (switchProject) {
		assert.equal(edit?.status, 'rejected');
		assert.equal(switched?.[0]?.status, 'fulfilled');
		assert.equal(controller.project?.title, 'New edit');
		assert.equal(deliveries.length, 0, 'a retired request never downloads the old timeline');
		assert.ok(exported?.status === 'rejected' && isExpectedWorkspaceCancellation(exported.reason));
	} else {
		assert.equal(edit?.status, 'fulfilled');
		assert.equal(exported?.status, 'fulfilled');
		assert.equal(deliveries.length, 1);
		const source = controller.project?.clips.find(clip => clip.id === clipId)?.sourceId;
		assert.equal(typeof source, 'string');
		assert.ok(deliveries[0]?.includes(String(source)), 'the delivered edit references the updated MIDI source');
	}
});
