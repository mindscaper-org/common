/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { audacityXmlAttribute, audacityXmlChildren, encodeAudacityBinaryXml } from '../src/common/editor/audacity-binary-xml.js';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import {
	initializeAup4Database, prepareAudacitySerializedDatabase, prepareAup4PortableExport, readAup4SampleBlock, upgradeAudacityProjectDatabase,
	validateAudacityProjectDatabase,
} from '../src/common/editor/aup4-database.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import { parseScapeProjectDocument, serializeScapeProjectDocument } from '../src/common/editor/scape-project-document.ts';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { applySoundscaperProjectCommand } from '../src/soundscaper/editor-project-commands.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { createAup3Fixture } from './aup3-fixture.js';
import { SQL } from './helpers/aup4-database-harness.js';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const projectRate = 8_000;
const trackRate = 48_000;
const samples = createFixtureSamples(18, (index) => (index - 9) / 32);
type Generation = 'aup3' | 'aup4';
type Project = ReturnType<typeof importSoundscaperAudacityProject>;
type Range = readonly [number, number];

async function openNative(authoredRange: Range | undefined) {
	const bytes = await createAup3Fixture({ SQL, sampleRate: projectRate, tracks: [{
		name: 'Native 48 kHz track', rate: trackRate, clips: [{ name: 'Original audio', samples: [...samples] }],
	}] });
	const database = new SQL.Database(prepareAudacitySerializedDatabase(bytes));
	try {
		const { document } = upgradeAudacityProjectDatabase(database).validation;
		if (authoredRange) {
			const [track] = audacityXmlChildren(document.root, 'wavetrack');
			track.content.push(
				{ kind: 'attribute', name: 'minFreq', type: 'double', value: authoredRange[0], digits: -1 },
				{ kind: 'attribute', name: 'maxFreq', type: 'double', value: authoredRange[1], digits: -1 },
			);
			const rewritten = encodeAudacityBinaryXml(document.root);
			database.run('UPDATE project SET dict = ?, doc = ? WHERE id = 1', [rewritten.dictionary, rewritten.document]);
		}
		const admitted = validateAudacityProjectDatabase(database, { validateReferences: true });
		assert.ok(admitted.document);
		const decoded = await decodeAudacityProjectTree(admitted.document.root, (id: number) => readAup4SampleBlock(database, id),
			{ sourceGeneration: 'aup3' });
		return { project: importSoundscaperAudacityProject(decoded.project), sources: decoded.sources };
	} finally { database.close(); }
}

function inspectNativeExport(project: Project, generation: Generation, sources: Awaited<ReturnType<typeof openNative>>['sources']) {
	const database = new SQL.Database();
	try {
		if (generation === 'aup3') initializeAup3Database(database);
		else initializeAup4Database(database);
		const entry = { projectId: 'mixed-rates', targetGeneration: generation, pool: null, database };
		const writer = createAup4SnapshotWrites({ requireWritableProject: () => entry });
		const context = { id: 'snapshot', checkCancelled() {}, progress() {} };
		const { snapshotId } = writer.begin({ projectId: entry.projectId, project, autosave: false }, context);
		for (const source of sources) writer.appendSource({ projectId: entry.projectId, snapshotId, source }, context);
		writer.finalize({ projectId: entry.projectId, snapshotId }, context);
		const validated = generation === 'aup3' ? prepareAup3PortableExport(database) : prepareAup4PortableExport(database);
		assert.ok(validated.document);
		const [track] = audacityXmlChildren(validated.document.root, 'wavetrack');
		assert.equal(audacityXmlAttribute(track, 'rate'), trackRate);
		const [clip] = audacityXmlChildren(track, 'waveclip');
		const [sequence] = audacityXmlChildren(clip, 'sequence');
		assert.equal(audacityXmlAttribute(sequence, 'numsamples'), samples.length);
		const [reference] = audacityXmlChildren(sequence, 'waveblock');
		const block = readAup4SampleBlock(database, Number(audacityXmlAttribute(reference, 'blockid')));
		assert.ok(block);
		const pcm = new DataView(block.samples.buffer, block.samples.byteOffset, block.samples.byteLength);
		assert.deepEqual(Float32Array.from(samples, (_, index) => pcm.getFloat32(index * 4, true)), samples);
		return [audacityXmlAttribute(track, 'minFreq'), audacityXmlAttribute(track, 'maxFreq')];
	} finally { database.close(); }
}

for (const [authoredRange, editableRange] of [
	[undefined, [0, 4_000]], [[100, 18_000], [100, 4_000]], [[6_000, 18_000], [0, 4_000]],
] as const) test(`an 8 kHz Audacity project with 48 kHz media opens with a usable spectrogram (${authoredRange})`, async () => {
	const { project, sources } = await openNative(authoredRange);
	const track = project.tracks[0];
	assert.ok(track?.type === 'audio');
	assert.deepEqual([track.spectrogram.minimumFrequency, track.spectrogram.maximumFrequency], editableRange);
	assert.equal(project.sampleRate, projectRate);
	assert.equal(sources[0]?.sampleRate, trackRate);
	assert.deepEqual(sources[0]?.channels, [samples]);
	const [clip] = project.clips;
	assert.ok(clip?.kind === 'audio');
	assert.equal(clip.durationFrames, 3);
	const reopened = parseScapeProjectDocument(serializeScapeProjectDocument(project));
	assert.ok(validateSoundscaperProject(reopened));
	assert.deepEqual(inspectNativeExport(reopened, 'aup4', sources), authoredRange ?? [0, 20_000]);
	const edited = applySoundscaperProjectCommand(reopened, { type: 'track/update', trackId: track.id,
		changes: { spectrogram: { ...track.spectrogram, minimumFrequency: 200, maximumFrequency: 3_900 } } });
	assert.deepEqual(inspectNativeExport(edited, 'aup4', sources), [200, 3_900]);
	assert.deepEqual(inspectNativeExport(reopened, 'aup3', sources), [undefined, undefined]);
});
