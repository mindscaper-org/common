/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAudioSource } from '../src/common/editor/project-media-factory.ts';
import { createAudioEditorProjectV17, validateAudioEditorProjectV17 } from '../src/common/editor/project-v17.ts';
import { admitCanonicalTakeCompDocumentGroupsV17 } from '../src/common/editor/take-comp-document-v17.ts';

const NOW = '2026-08-14T11:00:00.000Z';

test('the V17 factory admits its take media only once and keeps strict IDs', context => {
	const id = 'take-factory-source';
	const audio = createAudioSource({ id, name: 'Audio', sampleRate: 48_000, channelCount: 1, frameCount: 100 });
	const normalize = String.prototype.normalize;
	let checks = 0;
	context.mock.method(String.prototype, 'normalize', function (this: string, form?: string) {
		if (this === id) checks++;
		return normalize.call(this, form);
	});
	const project = createAudioEditorProjectV17({ now: NOW, sources: [audio] });
	assert.deepEqual(project.takeGroups, []);
	assert.equal(checks, 1);
	for (const badId of [' audio ', 'e\u0301', 'audio\u0001', 'a'.repeat(1_024)]) {
		assert.throws(() => createAudioEditorProjectV17({ now: NOW, sources: [{ ...audio, id: badId }] }),
			/canonical|cannot exceed/u);
		assert.throws(() => validateAudioEditorProjectV17({ ...project, sources: [{ ...audio, id: badId }] }),
			/canonical|cannot exceed/u);
	}
});

test('canonical take graph admission compares the same own-data arrays it normalized', () => {
	const project = createAudioEditorProjectV17({ now: NOW });
	let reads = 0;
	const rows = new Proxy(project.takeGroups, {
		get(target, key, receiver) {
			if (key === 'length') {
				reads++;
				throw new Error('ordinary length reads must not run during admission');
			}
			return Reflect.get(target, key, receiver) as unknown;
		},
	});
	assert.deepEqual(admitCanonicalTakeCompDocumentGroupsV17(rows, project), []);
	assert.equal(reads, 0);
});
