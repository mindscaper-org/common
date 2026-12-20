/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { AUDACITY_BINARY_XML_FIELDS, audacityXmlChildren, decodeAudacityBinaryXml, encodeAudacityBinaryXml } from '../src/common/editor/audacity-binary-xml.js';
import { recoverAudacityProjectDatabase } from '../src/common/editor/audacity-project-recovery.ts';
import { recoverAudacityProjectWithPages } from '../src/common/editor/audacity-project-page-recovery.ts';
import { inspectAudacityRecovery } from '../src/common/editor/audacity-recovery-inspection.ts';
import { repairAudacityNativeCopy } from '../src/common/editor/audacity-native-repair.ts';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { initializeAup4Database, insertAup4SampleBlock, readAup4SampleBlock, upgradeAudacityProjectDatabase, writeAup4Document } from '../src/common/editor/aup4-database.js';
import { openAudacityWithRecovery } from '../src/common/editor/controller/document/internal/native-project/audacity-recovery-open.ts';
import { streamAup4SourceAudio } from '../src/common/editor/aup4-import-audio.ts';
import type { Aup4ImportSourcePlan } from '../src/common/editor/aup4-import-plan.ts';
import { readRecoveredAudacitySamples } from '../src/common/editor/audacity-project-recovery-audio.ts';
import { AUP4_USER_VERSION, createAup4SampleBlock } from '../src/common/editor/aup4-profile.js';
import { createAup3Fixture } from './aup3-fixture.js';
import { SQL, documentBytes, firstSequence, projectTreeWithBlocks, projectWithBlocks } from './helpers/aup4-database-harness.js';

for (const generation of ['aup3', 'aup4'] as const) test(`${generation} editing-copy open recovers PCM after unreadable unused dictionary metadata`, async () => {
	const pcm = Float32Array.of(.25, -.5, .75, 0);
	const database = generation === 'aup3' ? new SQL.Database(await createAup3Fixture({ SQL })) : new SQL.Database();
	try {
		if (generation === 'aup4') {
			initializeAup4Database(database);
			const block = insertAup4SampleBlock(database, createAup4SampleBlock(pcm));
			writeAup4Document(database, projectWithBlocks(block, pcm.length), { autosave: false });
			database.run('DELETE FROM project_history');
		}
		const [[dictionary, document]] = database.exec('SELECT dict, doc FROM project WHERE id=1')[0]!.values as [[Uint8Array, Uint8Array]];
		const baseline = decodeAudacityBinaryXml(dictionary, document);
		assert.equal(baseline.charSize, 1);
		assert.ok(baseline.dictionaryTokens.every(token => token.id !== 65_535));
		const damaged = Uint8Array.from([...dictionary, AUDACITY_BINARY_XML_FIELDS.NAME, 255, 255, 1, 0, 0xff]);
		database.run('UPDATE project SET dict=? WHERE id=1', [damaged]);
		const before = database.export();
		const file = new File([before], `Project.${generation}`);
		const attempts: boolean[] = [];
		const recovered = await openAudacityWithRecovery({
			async openFile(_id, selected: File, { recover }: { recover?: boolean }) {
				assert.equal(selected, file);
				attempts.push(recover === true);
				const privateCopy = new SQL.Database(new Uint8Array(await selected.arrayBuffer()));
				try {
					if (recover) return recoverAudacityProjectDatabase(privateCopy);
					upgradeAudacityProjectDatabase(privateCopy);
					return assert.fail('Strict native validation should reject an unreadable dictionary record');
				} finally { privateCopy.close(); }
			},
		}, 'project', file, { recover: false });
		assert.deepEqual(attempts, [false, true]);
		assert.equal(recovered.source, 'project');
		const receipt = recovered.compatibilityReport.items.find(item => item.code === 'AUDACITY_UNUSED_DICTIONARY_NAMES_OMITTED');
		assert.equal(receipt?.data.count, 1);
		const decoded = await decodeAudacityProjectTree(recovered.document.root, () => assert.fail('planning reads no PCM'), {
			planAudio: true, sourceGeneration: generation,
		});
		assert.equal(decoded.project.clips[0]?.durationFrames, pcm.length);
		assert.deepEqual(await samples(database, recovered, decoded.sources[0] as Aup4ImportSourcePlan), [...pcm]);
		const encoded = encodeAudacityBinaryXml(recovered.document, { reuseOriginal: true });
		assert.deepEqual(decodeAudacityBinaryXml(encoded.dictionary, encoded.document).root, recovered.document.root);
		assert.equal(inspectAudacityRecovery(database).nativeCopyVerified, false);
		assert.deepEqual(database.export(), before);
	} finally { database.close(); }
});

test('Audacity editing recovery and direct decoding accept implicit block starts', async () => {
	const database = new SQL.Database();
	try {
		initializeAup4Database(database);
		const first = insertAup4SampleBlock(database, createAup4SampleBlock(Float32Array.of(0.25, -0.5)));
		const second = insertAup4SampleBlock(database, createAup4SampleBlock(Float32Array.of(0.75)));
		const root = projectTreeWithBlocks([{ blockId: first, start: 0, sampleCount: 2 }, { blockId: second, start: 2, sampleCount: 1 }]);
		const blocks = audacityXmlChildren(firstSequence(root), 'waveblock');
		blocks[0].content = blocks[0].content.filter((entry: { name?: string }) => entry.name !== 'length');
		blocks[1].content = blocks[1].content.filter((entry: { name?: string }) => entry.name !== 'start');
		writeAup4Document(database, encodeAudacityBinaryXml(root), { autosave: false });
		const before = database.export();
		const recovered = recoverAudacityProjectDatabase(database);
		const decoded = await decodeAudacityProjectTree(recovered.document.root, () => assert.fail('planning reads no PCM'), { planAudio: true });
		assert.equal(decoded.project.clips.length, 1);
		assert.deepEqual(await samples(database, recovered, decoded.sources[0] as Aup4ImportSourcePlan), [0.25, -0.5, 0.75]);
		const direct = await decodeAudacityProjectTree(root, (id: number) => readAup4SampleBlock(database, id));
		const directPcm = direct.sources[0]?.channels?.[0];
		assert.ok(directPcm);
		assert.deepEqual(Array.from(directPcm), [0.25, -0.5, 0.75]);
		assert.deepEqual(database.export(), before);
	} finally { database.close(); }
});

test('Audacity recovery retains a damaged block with an implied start and repairs its effective ID', async () => {
	const database = new SQL.Database();
	try {
		initializeAup4Database(database);
		const good = insertAup4SampleBlock(database, createAup4SampleBlock(Float32Array.of(0.25, -0.5)));
		const root = projectTreeWithBlocks([
			{ blockId: good, start: 0, sampleCount: 2 }, { blockId: 0, start: 2, sampleCount: 3 },
			{ blockId: good, start: 5, sampleCount: 2 },
		]);
		const damaged = audacityXmlChildren(firstSequence(root), 'waveblock')[1];
		damaged.content = damaged.content.filter((entry: { name?: string }) => entry.name !== 'start');
		damaged.content.unshift({ kind: 'attribute', name: 'blockid', type: 'long-long', value: good });
		writeAup4Document(database, encodeAudacityBinaryXml(root), { autosave: false });
		const before = database.export();
		const recovered = recoverAudacityProjectDatabase(database);
		const decoded = await decodeAudacityProjectTree(recovered.document.root, () => assert.fail('planning reads no PCM'), { planAudio: true });
		assert.equal(decoded.project.clips.length, 1);
		assert.deepEqual(await samples(database, recovered, decoded.sources[0] as Aup4ImportSourcePlan), [0.25, -0.5, 0, 0, 0, 0.25, -0.5]);
		assert.equal(recovered.compatibilityReport.items.find(item => item.code === 'RECOVERED_AUDIO_SILENCE')?.data.silentFrames, 3);
		assert.deepEqual(database.export(), before);
	} finally { database.close(); }
});

test('recovery chooses the last saved project after corrupt autosave without modifying input', () => {
	const database = new SQL.Database();
	try {
		initializeAup4Database(database);
		writeAup4Document(database, documentBytes(44_100), { autosave: false });
		writeAup4Document(database, documentBytes(48_000));
		database.run('UPDATE autosave SET doc = substr(doc, 1, length(doc) - 1)');
		const before = database.export();
		const recovered = recoverAudacityProjectDatabase(database);
		assert.equal(recovered.source, 'project');
		assert.equal(recovered.summary.sampleRate, 44_100);
		assert.equal(recovered.recovery.failures[0]?.source, 'autosave');
		assert.ok(recovered.compatibilityReport.items.some((item) => item.code === 'RECOVERED_DOCUMENT'));
		assert.deepEqual(database.export(), before);
	} finally { database.close(); }
});

test('recovery finds a usable committed history snapshot after both current documents fail', () => {
	const database = new SQL.Database();
	try {
		initializeAup4Database(database);
		writeAup4Document(database, documentBytes(44_100), { autosave: false });
		writeAup4Document(database, documentBytes(48_000), { autosave: false });
		writeAup4Document(database, documentBytes(96_000));
		database.run('UPDATE project SET doc = x\'ff\'');
		database.run('UPDATE autosave SET doc = x\'ff\'');
		database.run('UPDATE project_history SET doc = x\'ff\' WHERE generation = 2');
		const recovered = recoverAudacityProjectDatabase(database);
		assert.equal(recovered.source, 'history');
		assert.equal(recovered.generation, 1);
		assert.equal(recovered.summary.sampleRate, 44_100);
	} finally { database.close(); }
});

test('recovery rejects future profiles instead of downgrading to a readable older document', () => {
	const database = new SQL.Database();
	try {
		initializeAup4Database(database);
		writeAup4Document(database, documentBytes(44_100), { autosave: false });
		writeAup4Document(database, documentBytes(48_000, '99.0.0'));
		const before = database.export();
		assert.throws(() => recoverAudacityProjectDatabase(database), { code: 'NEWER_XML' });
		assert.deepEqual(database.export(), before);
		database.run(`PRAGMA user_version = ${String(AUP4_USER_VERSION + 1)}`);
		assert.throws(() => recoverAudacityProjectDatabase(database), { code: 'NEWER_DATABASE' });
	} finally { database.close(); }
});

for (const omitStart of [false, true]) test(`missing AUP3 blocks become exactly timed silence with ${omitStart ? 'implicit' : 'explicit'} starts`, async () => {
	const bytes = await createAup3Fixture({ SQL, tracks: [{ name: 'Damaged recording', clips: [{ offset: 2,
		blocks: [{ id: 1, samples: [0.25, -0.5], omitStart }, { id: 2, samples: [0.75, 0.5, 0.25], missing: true, omitStart },
			{ id: 3, samples: [-0.25], omitStart }] }] }] });
	const database = new SQL.Database(bytes);
	try {
		const before = database.export();
		const recovered = recoverAudacityProjectDatabase(database);
		const decoded = await decodeAudacityProjectTree(recovered.document.root, () => assert.fail('planning reads no PCM'), { planAudio: true });
		assert.equal(decoded.project.clips[0]?.timelineStartFrame, 96_000);
		assert.equal(decoded.project.clips[0]?.durationFrames, 6);
		assert.deepEqual(await samples(database, recovered, decoded.sources[0] as Aup4ImportSourcePlan), [0.25, -0.5, 0, 0, 0, -0.25]);
		const loss = recovered.compatibilityReport.items.find((item) => item.code === 'RECOVERED_AUDIO_SILENCE');
		assert.equal(loss?.data.blockId, 2);
		assert.equal(loss?.data.silentFrames, 3);
		assert.equal(inspectAudacityRecovery(database).canRepair, true);
		assert.deepEqual(database.export(), before);
	} finally { database.close(); }
});

test('AUP3 editing-copy recovery retains two independently anchored losses and a readable middle block', async () => {
	const bytes = await createAup3Fixture({ SQL, tracks: [{ name: 'Interrupted recording', clips: [{ offset: 2, trimLeft: 1 / 48_000, trimRight: 1 / 48_000,
		blocks: [{ id: 1, samples: [0.25, -0.5] },
			{ id: 2, samples: [0.5, 0.75], missing: true }, { id: 3, samples: [0.25], missing: true, omitStart: true },
			{ id: 4, samples: [0.125, -0.125] },
			{ id: 5, samples: [0.75], missing: true }, { id: 6, samples: [-0.75, -0.5], missing: true, omitStart: true },
			{ id: 7, samples: [-0.25], omitStart: true }],
	}] }] });
	const database = new SQL.Database(bytes);
	try {
		const before = database.export();
		const recovered = await recoverAudacityProjectWithPages(database, new Blob([before]));
		const decoded = await decodeAudacityProjectTree(recovered.validation.document.root, () => assert.fail('planning reads no PCM'), { planAudio: true });
		const clip = decoded.project.clips[0];
		assert.ok(clip);
		assert.deepEqual([clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames, clip.sourceDurationFrames], [96_001, 1, 9, 9]);
		const plan = decoded.sources[0] as Aup4ImportSourcePlan;
		assert.deepEqual(plan.channelPlans[0]?.blocks.map(({ blockId, start, frameCount }) => [blockId, start, frameCount]),
			[[1, 0, 2], [-3, 2, 3], [4, 5, 2], [-3, 7, 3], [7, 10, 1]]);
		assert.deepEqual(await samples(database, recovered.validation, plan), [0.25, -0.5, 0, 0, 0, 0.125, -0.125, 0, 0, 0, -0.25]);
		const losses = recovered.validation.compatibilityReport.items.filter(item => item.code === 'RECOVERED_AUDIO_SILENCE');
		assert.deepEqual(losses.map(item => [item.data.blockIds, item.data.startFrame, item.data.silentFrames]),
			[[[2, 3], 2, 3], [[5, 6], 7, 3]]);
		const native = inspectAudacityRecovery(database);
		assert.equal(native.canRepair, false);
		assert.equal(native.nativeCopyVerified, false);
		assert.throws(() => repairAudacityNativeCopy(database), /Use editing-copy recovery/u);
		assert.deepEqual(database.export(), before);
	} finally { database.close(); }
});

test('AUP4 editing-copy recovery keeps implicit adjacent audio around an unavailable run', async () => {
	const database = new SQL.Database();
	try {
		initializeAup4Database(database);
		const prefix = insertAup4SampleBlock(database, createAup4SampleBlock(Float32Array.of(0.25, -0.5)));
		const suffix = insertAup4SampleBlock(database, createAup4SampleBlock(Float32Array.of(0.5, -0.125)));
		const root = projectTreeWithBlocks([
			{ blockId: prefix, start: 0, sampleCount: 2 }, { blockId: 31, start: 2, sampleCount: 2 },
			{ blockId: 32, start: 4, sampleCount: 1 }, { blockId: suffix, start: 5, sampleCount: 2 },
		]);
		for (const block of audacityXmlChildren(firstSequence(root), 'waveblock')) {
			block.content = block.content.filter((entry: { name?: string }) => entry.name !== 'start' && entry.name !== 'length');
		}
		writeAup4Document(database, encodeAudacityBinaryXml(root), { autosave: false });
		const before = database.export();
		const recovered = recoverAudacityProjectDatabase(database);
		const decoded = await decodeAudacityProjectTree(recovered.document.root, () => assert.fail('planning reads no PCM'), { planAudio: true });
		assert.equal(decoded.project.clips[0]?.durationFrames, 7);
		assert.deepEqual(await samples(database, recovered, decoded.sources[0] as Aup4ImportSourcePlan), [0.25, -0.5, 0, 0, 0, 0.5, -0.125]);
		const loss = recovered.compatibilityReport.items.find(item => item.code === 'RECOVERED_AUDIO_SILENCE');
		assert.deepEqual([loss?.data.blockIds, loss?.data.startFrame, loss?.data.silentFrames], [[31, 32], 2, 3]);
		assert.deepEqual(database.export(), before);
	} finally { database.close(); }
});

test('Audacity editing-copy recovery keeps the ambiguity diagnostic when readable middle PCM cannot be placed', async () => {
	const bytes = await createAup3Fixture({ SQL, tracks: [{ clips: [{ offset: 2, blocks: [
		{ id: 1, samples: [0.25], omitStart: true }, { id: 2, samples: [0.5], missing: true, omitStart: true },
		{ id: 3, samples: [0.125], omitStart: true }, { id: 4, samples: [-0.25, 0.25], missing: true, omitStart: true },
		{ id: 5, samples: [-0.125], omitStart: true },
	] }] }] });
	const database = new SQL.Database(bytes);
	try {
		const before = database.export();
		const recovered = recoverAudacityProjectDatabase(database);
		assert.ok(recovered.compatibilityReport.items.some(item => item.code === 'RECOVERY_CLIP_OMITTED' && /Ambiguous implicit/u.test(item.message)));
		assert.ok(!recovered.compatibilityReport.items.some(item => item.code === 'RECOVERED_AUDIO_SILENCE'));
		assert.deepEqual(database.export(), before);
	} finally { database.close(); }
});

test('one frame per unavailable reference can prove the position of a readable middle block', async () => {
	const bytes = await createAup3Fixture({ SQL, tracks: [{ clips: [{ blocks: [
		{ id: 1, samples: [0.25], omitStart: true }, { id: 2, samples: [0.5], missing: true, omitStart: true },
		{ id: 3, samples: [0.125], omitStart: true }, { id: 4, samples: [-0.25], missing: true, omitStart: true },
		{ id: 5, samples: [-0.125], omitStart: true },
	] }] }] });
	const database = new SQL.Database(bytes);
	try {
		const recovered = recoverAudacityProjectDatabase(database);
		const decoded = await decodeAudacityProjectTree(recovered.document.root, () => assert.fail('planning reads no PCM'), { planAudio: true });
		assert.deepEqual(await samples(database, recovered, decoded.sources[0] as Aup4ImportSourcePlan), [0.25, 0, 0.125, 0, -0.125]);
		assert.deepEqual(recovered.compatibilityReport.items.filter(item => item.code === 'RECOVERED_AUDIO_SILENCE').map(item => item.data.startFrame), [1, 3]);
		assert.equal(inspectAudacityRecovery(database).canRepair, false);
	} finally { database.close(); }
});

test('aggregate recovery does not count existing authored silence as newly lost audio', async () => {
	const bytes = await createAup3Fixture({ SQL, tracks: [{ clips: [{ blocks: [
		{ id: 1, samples: [0.25] }, { id: 2, samples: [0.5], missing: true },
		{ id: -2, omitStart: true }, { id: 3, samples: [-0.25, 0.25], missing: true, omitStart: true },
		{ id: 4, samples: [-0.125] },
	] }] }] });
	const database = new SQL.Database(bytes);
	try {
		const recovered = recoverAudacityProjectDatabase(database);
		const decoded = await decodeAudacityProjectTree(recovered.document.root, () => assert.fail('planning reads no PCM'), { planAudio: true });
		assert.deepEqual(await samples(database, recovered, decoded.sources[0] as Aup4ImportSourcePlan), [0.25, 0, 0, 0, 0, 0, -0.125]);
		const loss = recovered.compatibilityReport.items.find(item => item.code === 'RECOVERED_AUDIO_SILENCE');
		assert.deepEqual([loss?.data.blockIds, loss?.data.originalFrames, loss?.data.silentFrames], [[2, 3], 5, 3]);
	} finally { database.close(); }
});

for (const invalidId of [0, -1]) {
	test(`Audacity recovery preserves adjacent PCM when block ID ${invalidId} is invalid`, async () => {
		const original = await createAup3Fixture({ SQL, tracks: [{ clips: [{ offset: 2, declaredSamples: 6, blocks: [
			{ id: 1, start: 0, samples: [0.25, -0.5] },
			{ id: invalidId, start: 2 },
			{ id: 3, start: 5, samples: [-0.25] },
		] }] }] });
		const database = new SQL.Database(original);
		try {
			const before = database.export();
			const recovered = recoverAudacityProjectDatabase(database);
			const decoded = await decodeAudacityProjectTree(recovered.document.root, () => assert.fail('planning reads no PCM'), { planAudio: true });
			assert.equal(decoded.project.clips.length, 1);
			assert.equal(decoded.project.clips[0]?.timelineStartFrame, 96_000);
			assert.equal(decoded.project.clips[0]?.durationFrames, 6);
			assert.deepEqual(await samples(database, recovered, decoded.sources[0] as Aup4ImportSourcePlan), [0.25, -0.5, 0, 0, 0, -0.25]);
			const repair = recovered.compatibilityReport.items.find((item) => item.code === 'RECOVERED_AUDIO_SILENCE');
			assert.equal(repair?.data.blockId, invalidId);
			assert.equal(repair?.data.silentFrames, 3);
			assert.deepEqual(database.export(), before);
		} finally { database.close(); }
	});
}

test('truncated PCM keeps its readable prefix, repairs the silent tail, and ignores broken preview summaries', async () => {
	const database = new SQL.Database();
	try {
		initializeAup4Database(database);
		const block = createAup4SampleBlock(Float32Array.of(0.25, -0.5, 0.75, -0.25));
		const id = insertAup4SampleBlock(database, block);
		writeAup4Document(database, projectWithBlocks(id, 4));
		database.run('UPDATE sampleblocks SET samples = substr(samples, 1, 9), summary256 = x\'00\', sumrms = NULL');
		const recovered = recoverAudacityProjectDatabase(database);
		const decoded = await decodeAudacityProjectTree(recovered.document.root, () => assert.fail('planning reads no PCM'), { planAudio: true });
		assert.deepEqual(await samples(database, recovered, decoded.sources[0] as Aup4ImportSourcePlan), [0.25, -0.5, 0, 0]);
		assert.ok(recovered.compatibilityReport.items.some((item) => item.data.silentFrames === 2));
	} finally { database.close(); }
});

for (const damage of ['waveform summaries', 'nested cut line']) {
	test(`editing recovery keeps the latest playable Audacity edit with damaged ${damage}`, async () => {
		const database = new SQL.Database();
		try {
			initializeAup4Database(database);
			writeAup4Document(database, documentBytes(44_100), { autosave: false });
			const id = insertAup4SampleBlock(database, createAup4SampleBlock(Float32Array.of(0.25, -0.5)));
			const tree = projectTreeWithBlocks([{ blockId: id, start: 0, sampleCount: 2 }]);
			if (damage === 'waveform summaries') database.run("UPDATE sampleblocks SET summary256 = x'00', sumrms = NULL");
			else {
				const broken = projectTreeWithBlocks([{ blockId: id, start: 1, sampleCount: 2 }]);
				const firstClip = (root: typeof tree) => audacityXmlChildren(audacityXmlChildren(root, 'wavetrack')[0], 'waveclip')[0];
				firstClip(tree).content.push({ kind: 'node', node: firstClip(broken) });
			}
			writeAup4Document(database, encodeAudacityBinaryXml(tree));
			const before = database.export();
			const recovered = recoverAudacityProjectDatabase(database);
			assert.equal(recovered.source, 'autosave');
			const decoded = await decodeAudacityProjectTree(recovered.document.root, () => assert.fail('planning reads no PCM'), { planAudio: true });
			assert.equal(decoded.project.clips.length, 1);
			assert.deepEqual(await samples(database, recovered, decoded.sources[0] as Aup4ImportSourcePlan), [0.25, -0.5]);
			if (damage === 'nested cut line') {
				assert.ok(decoded.compatibilityReport.items.some((item: { code: string }) => item.code === 'UNSUPPORTED_NESTED_WAVECLIP'));
			}
			assert.deepEqual(database.export(), before);
		} finally { database.close(); }
	});
}

test('unreconstructable clip structure is omitted without shifting an intact later clip', async () => {
	const bytes = await createAup3Fixture({ SQL, tracks: [{ clips: [
		{ offset: 1, samples: [0.5], blockStart: 10 }, { offset: 3, samples: [0.25, -0.25] },
	] }] });
	const database = new SQL.Database(bytes);
	try {
		const recovered = recoverAudacityProjectDatabase(database);
		const decoded = await decodeAudacityProjectTree(recovered.document.root, () => assert.fail('planning reads no PCM'), { planAudio: true });
		assert.equal(decoded.project.clips.length, 1);
		assert.equal(decoded.project.clips[0]?.timelineStartFrame, 144_000);
		assert.ok(recovered.compatibilityReport.items.some((item) => item.code === 'RECOVERY_CLIP_OMITTED'));
	} finally { database.close(); }
});

test('an unreadable SQLite history page still allows its intact saved project and PCM to be salvaged', async () => {
	const original = new SQL.Database();
	let bytes: Uint8Array;
	try {
		initializeAup4Database(original);
		const id = insertAup4SampleBlock(original, createAup4SampleBlock(Float32Array.of(0.25, -0.5)));
		writeAup4Document(original, projectWithBlocks(id, 2), { autosave: false });
		const historyPage = Number(original.exec("SELECT rootpage FROM sqlite_master WHERE name = 'project_history'")[0]!.values[0]![0]);
		bytes = original.export();
		const pageSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(16);
		bytes[(historyPage - 1) * pageSize] = 0xff;
	} finally { original.close(); }
	const damaged = new SQL.Database(bytes);
	try {
		const recovered = recoverAudacityProjectDatabase(damaged);
		const decoded = await decodeAudacityProjectTree(recovered.document.root, () => assert.fail('planning reads no PCM'), { planAudio: true });
		assert.deepEqual(await samples(damaged, recovered, decoded.sources[0] as Aup4ImportSourcePlan), [0.25, -0.5]);
		assert.ok(recovered.compatibilityReport.items.some((item) => item.code === 'SQLITE_PARTIAL_RECOVERY'));
	} finally { damaged.close(); }
});

test('recovery refuses unsafe schemas and explains when no project document can be read', () => {
	const database = new SQL.Database();
	try {
		initializeAup4Database(database);
		writeAup4Document(database, documentBytes(44_100));
		database.run('CREATE TRIGGER unsafe AFTER INSERT ON project BEGIN DELETE FROM sampleblocks; END');
		assert.throws(() => recoverAudacityProjectDatabase(database), /Unexpected SQLite schema object/u);
		database.run('DROP TRIGGER unsafe');
		database.run('UPDATE autosave SET doc = x\'ff\'');
		assert.throws(() => recoverAudacityProjectDatabase(database), /No readable Audacity project.*original file.*Audacity Project Tools/u);
	} finally { database.close(); }
});

async function samples(database: unknown, recovered: ReturnType<typeof recoverAudacityProjectDatabase>, source: Aup4ImportSourcePlan): Promise<number[]> {
	const result: number[] = [];
	for await (const chunk of streamAup4SourceAudio(source, (block, offset, frames) => readRecoveredAudacitySamples(database, recovered.audio, block, offset, frames))) {
		result.push(...chunk[0]!);
	}
	return result;
}
