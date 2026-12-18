/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { deferred } from './helpers/async-test-control.ts';
import { createFixture, project } from './helpers/native-project-service-fixture.ts';

for (const outcome of ['restored', 'offline', 'cancelled'] as const) test(`Scape save checks a ${outcome} linked timeline before preparing a destination`, async () => {
	const snapshot = { ...project(), clips: [{ id: 'clip-a', sourceId: 'original' }, { id: 'clip-b', sourceId: 'original' }] };
	const recovery = deferred<AbortSignal>(), settle = deferred<void>();
	const calls: string[] = [];
	const saveTarget = { id: 'existing-destination' };
	let missing = true;
	const fixture = createFixture({
		getProject: () => snapshot,
		hasMissingTimelineSources: () => missing,
		recoverOfflineTimelineSources: async (signal, ids) => {
			assert.deepEqual([...ids], ['original']);
			calls.push('recover');
			recovery.resolve(signal);
			await settle.promise;
			missing = outcome === 'offline';
		},
		fileService: {
			isDesktop: true,
			chooseSaveTarget: async () => ({ browserDownload: true }),
			prepareSave: async request => {
				calls.push('destination');
				return { mode: 'blob', fileName: request.suggestedName, target: { browserDownload: true } };
			},
			saveFile: async request => ({ fileName: request.suggestedName, size: request.blob.size }),
			releaseSaveTarget: async target => { assert.equal(target, saveTarget); calls.push('release'); },
		},
		exportScapeProject: async (_project, _store, options) => {
			assert.equal(options.signal, await recovery.promise);
			calls.push('archive');
			return { blob: new Blob(['scape']), manifest: {} };
		},
	});
	const service = createNativeProjectService(fixture.runtime);
	const saving = service.saveScape({ useFileSystemAccess: false, saveTarget });
	const signal = await Promise.race([recovery.promise, saving.then(() => assert.fail('Save reached publication before recovery'))]);
	assert.deepEqual(calls, ['recover']);
	if (outcome === 'cancelled') {
		fixture.lifetime.cancelTask('native-project-save');
		assert.equal(signal.aborted, true);
	}
	settle.resolve();
	if (outcome === 'restored') {
		assert.ok('manifest' in await saving);
		assert.deepEqual(calls, ['recover', 'destination', 'archive']);
	} else {
		await assert.rejects(saving, outcome === 'offline' ? /Missing sources/u : { name: 'AbortError' });
		assert.deepEqual(calls, ['recover', 'release']);
	}
});
