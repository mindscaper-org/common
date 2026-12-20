/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAup3Fixture } from './aup3-fixture.js';
import { SQL } from './helpers/aup4-database-harness.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { initializeAup3Database, prepareAup3PortableExport, writeAup3Document } from '../src/common/editor/aup3-database.ts';
import type { Aup3XmlNode } from '../src/common/editor/aup3-profile.ts';
import { audacityXmlAttribute, decodeAudacityBinaryXml, encodeAudacityBinaryXml } from '../src/common/editor/audacity-binary-xml.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import {
	initializeAup4Database, insertAup4SampleBlock, prepareAup4PortableExport, prepareAudacitySerializedDatabase,
	readAup4Document, readAup4SampleBlock, upgradeAudacityProjectDatabase, writeAup4Document,
} from '../src/common/editor/aup4-database.js';
import { AUP4_AUDACITY_VERSION, AUP4_BINARY_XML_VERSION } from '../src/common/editor/aup4-profile-values.js';
import { createAup4SampleBlock } from '../src/common/editor/aup4-sample-block.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import type { NativeAup4Client } from '../src/common/editor/controller/document/native-project-types.ts';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';

const samples = [0.125, -0.5, 0.75];

async function sourceFile(legacySnap: 'on' | 'off' | 'ON', modernSnap: boolean | null) {
	const bytes = await createAup3Fixture({ SQL, tracks: [
		{ name: 'Audio', samples },
	] });
	const source = new SQL.Database(bytes);
	try {
		const stored = readAup4Document(source);
		assert.ok(stored);
		const { dictionary, document } = stored;
		const root: Aup3XmlNode = decodeAudacityBinaryXml(dictionary, document).root;
		const attrs: Array<readonly [string, string, string | number | boolean]> = [['snapto', 'string', legacySnap]];
		if (modernSnap !== null) attrs.push(
			['version', 'string', AUP4_BINARY_XML_VERSION], ['audacityversion', 'string', AUP4_AUDACITY_VERSION],
			['snap_enabled', 'bool', modernSnap], ['snap_type', 'int', 8], ['snap_triplets', 'bool', false],
		);
		const content = root.content.filter(entry => entry.kind !== 'attribute' || !attrs.some(([name]) => name === entry.name));
		content.unshift(...attrs.map(([name, type, value]) => ({ kind: 'attribute' as const, name, type, value })));
		const encoded = encodeAudacityBinaryXml({ ...root, content });
		if (modernSnap === null) {
			writeAup3Document(source, encoded, { autosave: false });
			return new File([Uint8Array.from(source.export())], 'Native snap setting.aup3');
		}
		const modern = new SQL.Database();
		try {
			initializeAup4Database(modern);
			assert.equal(insertAup4SampleBlock(modern, createAup4SampleBlock(Float32Array.from(samples))), 1);
			writeAup4Document(modern, encoded, { autosave: false });
			assert.ok(prepareAup4PortableExport(modern).document);
			return new File([Uint8Array.from(modern.export())], 'Native snap setting.aup4');
		} finally { modern.close(); }
	} finally { source.close(); }
}

for (const { generation, legacySnap, modernSnap, expected } of [
	{ generation: 'aup3', legacySnap: 'on', modernSnap: null, expected: true },
	{ generation: 'aup4', legacySnap: 'on', modernSnap: null, expected: true },
	{ generation: 'aup3', legacySnap: 'off', modernSnap: null, expected: false },
	{ generation: 'aup3', legacySnap: 'ON', modernSnap: null, expected: false },
	{ generation: 'aup3', legacySnap: 'on', modernSnap: false, expected: false },
	{ generation: 'aup4', legacySnap: 'off', modernSnap: true, expected: true },
] as const) test(`native ${legacySnap}/${String(modernSnap)} snap setting survives stock ${generation} export`, async context => {
	const sourceGeneration = modernSnap === null ? 'aup3' : 'aup4';
	const saved = new SQL.Database();
	const initialize = generation === 'aup3' ? initializeAup3Database : initializeAup4Database;
	const verify = generation === 'aup3' ? prepareAup3PortableExport : prepareAup4PortableExport;
	initialize(saved);
	const entry = { projectId: 'native', database: saved, pool: null, targetGeneration: generation };
	const operation = { id: 'save', checkCancelled() {}, progress() {} };
	const writer = createAup4SnapshotWrites({ requireWritableProject: () => entry });
	let opening: InstanceType<typeof SQL.Database> | null = null;
	context.after(() => { opening?.close(); saved.close(); });
	const client: NativeAup4Client = { ...createFixture().runtime.createAup4Client({}),
		async openFile(_id, file) {
			assert.ok(file instanceof File);
			opening = new SQL.Database(prepareAudacitySerializedDatabase(new Uint8Array(await file.arrayBuffer())));
			return { readOnly: false, sourceGeneration };
		},
		async decode() {
			const database = opening;
			assert.ok(database);
			const { document } = upgradeAudacityProjectDatabase(database).validation;
			const decoded = await decodeAudacityProjectTree(document.root,
				(id: number) => readAup4SampleBlock(database, id), { sourceGeneration });
			return { ...decoded, sources: decoded.sources.map(({ sourceId, sampleRate, channels }) => {
				assert.ok(channels);
				return { sourceId, sampleRate, channels };
			}) };
		},
		async close() { opening?.close(); opening = null; },
		async writeSnapshot(_id, project, sources) {
			const { snapshotId } = writer.begin({ projectId: entry.projectId, project, autosave: false }, operation);
			for await (const source of sources) writer.appendSource({ projectId: entry.projectId, snapshotId, source }, operation);
			return writer.finalize({ projectId: entry.projectId, snapshotId }, operation);
		},
		async export() { return { bytes: saved.export(), validation: { ...verify(saved) } }; },
	};
	const { controller } = await controllerSession(context, { aup4Client: client, adaptAudacityProject: importSoundscaperAudacityProject });
	await controller.actions.project.openAup4(await sourceFile(legacySnap, modernSnap));
	const original = controller.project;
	assert.ok(validateSoundscaperProject(original));
	const snapped = controller.actions.timeline.snapFrame(31_000);
	const save = generation === 'aup3' ? controller.actions.project.saveAup3 : controller.actions.project.saveAup4;
	let bytes: ArrayBuffer | undefined;
	const result = await save({ useFileSystemAccess: false, saveFile: async request => {
		bytes = await request.blob.arrayBuffer();
		return { fileName: request.suggestedName, size: request.blob.size };
	} });
	assert.ok(result && !('cancelled' in result) && bytes instanceof ArrayBuffer);
	const output = new SQL.Database(new Uint8Array(bytes));
	try {
		const { document } = verify(output);
		assert.ok(document);
		const { project, sources } = await decodeAudacityProjectTree(document.root,
			(id: number) => readAup4SampleBlock(output, id), { sourceGeneration: generation });
		assert.deepEqual(sources[0]?.channels, [Float32Array.from(samples)]);
		const wire = generation === 'aup3' ? audacityXmlAttribute(document.root, 'snapto') : audacityXmlAttribute(document.root, 'snap_enabled');
		const originalSnap = original.snap;
		const reopenedSnap = project.snap;
		assert.ok(originalSnap && typeof originalSnap === 'object' && 'enabled' in originalSnap && 'mode' in originalSnap);
		assert.ok(reopenedSnap && typeof reopenedSnap === 'object' && 'enabled' in reopenedSnap);
		assert.deepEqual({ enabled: originalSnap.enabled, mode: originalSnap.mode, snapped, wire, reopened: reopenedSnap.enabled }, {
			enabled: expected, mode: 'nearest', snapped: expected ? 48_000 : 31_000,
			wire: generation === 'aup3' ? (expected ? 'on' : 'off') : expected, reopened: expected,
		});
	} finally { output.close(); }
});
