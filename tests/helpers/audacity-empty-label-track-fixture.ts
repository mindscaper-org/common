/* SPDX-License-Identifier: AGPL-3.0-only */

import { initializeAup3Database, writeAup3Document } from '../../src/common/editor/aup3-database.ts';
import { createAup3ProjectDocument } from '../../src/common/editor/aup3-profile.ts';
import { initializeAup4Database, writeAup4Document } from '../../src/common/editor/aup4-database.js';
import { createAup4ProjectTree } from '../../src/common/editor/aup4-profile.js';
import { encodeAudacityBinaryXml } from '../../src/common/editor/audacity-binary-xml.js';
import { createSoundscaperProject } from '../../src/soundscaper/editor-project.ts';
import { SQL } from './aup4-database-harness.js';

export function createAudacityEmptyLabelTrackFixture(generation: 'aup3' | 'aup4') {
	const project = createSoundscaperProject({
		id: 'cue-track-fixture', sampleRate: 48_000,
		tracks: [
			{ type: 'audio', id: 'before', name: 'Audio before', clipIds: [] },
			{ type: 'label', id: 'empty', name: 'Cues later', height: 112, labels: [] },
			{ type: 'audio', id: 'after', name: 'Audio after', clipIds: [] },
			{ type: 'label', id: 'filled', name: 'Cue sheet', labels: [
				{ id: 'cue', title: 'Imported cue', startFrame: 24_000, endFrame: 24_000 },
			] },
		],
		selection: { trackIds: ['empty', 'filled'] },
	});
	const database = new SQL.Database();
	try {
		if (generation === 'aup3') {
			initializeAup3Database(database);
			writeAup3Document(database, encodeAudacityBinaryXml(createAup3ProjectDocument(project).document), { autosave: false });
		} else {
			initializeAup4Database(database);
			writeAup4Document(database, encodeAudacityBinaryXml(createAup4ProjectTree(project)), { autosave: false });
		}
		return database.export();
	} finally {
		database.close();
	}
}
