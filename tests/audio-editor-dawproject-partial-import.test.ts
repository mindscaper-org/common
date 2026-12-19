/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { configure } from '@zip.js/zip.js/index-native.js';
import { zipSync } from 'fflate';

import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { writeDawprojectArchive } from '../src/common/editor/dawproject-archive.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';

configure({ useWebWorkers: false });

const SAMPLE_RATE = 48_000;
const FRAMES = 64;

interface ArchiveFixtureOptions {
	readonly damaged?: 'audio/first.wav' | 'metadata.xml' | 'project.xml' | 'devices/foreign.bin';
	readonly metadataEntries?: Readonly<Record<string, Uint8Array>>;
	readonly projectEntries?: Readonly<Record<string, Uint8Array>>;
}

async function twoSourceArchive({ damaged, metadataEntries, projectEntries }: ArchiveFixtureOptions = {}): Promise<Blob & { name: string }> {
	const projectXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Project version="1.0">
  <Application name="Other DAW" version="9"/>
  <Transport><Tempo unit="bpm" value="90" id="tempo"/><TimeSignature numerator="4" denominator="4" id="sig"/></Transport>
  <Structure>
    <Track contentType="audio" id="t1" name="Stems"><Channel role="regular" destination="m" id="c1">${damaged === 'devices/foreign.bin'
		? '<Devices><Vst3Plugin deviceName="Foreign effect" deviceID="foreign"><State path="devices/foreign.bin"/></Vst3Plugin></Devices>' : ''}</Channel></Track>
    <Track contentType="audio" id="mt" name="Master"><Channel role="master" id="m"/></Track>
  </Structure>
  <Arrangement id="arr"><Lanes timeUnit="seconds" id="l0"><Lanes track="t1" id="l1"><Clips id="cl">
    <Clip time="0" duration="0.001" playStart="0" name="First"><Audio channels="1" duration="${FRAMES / SAMPLE_RATE}" sampleRate="${SAMPLE_RATE}" id="a1"><File path="audio/first.wav"/></Audio></Clip>
    <Clip time="1" duration="0.001" playStart="0" name="Second"><Audio channels="1" duration="${FRAMES / SAMPLE_RATE}" sampleRate="${SAMPLE_RATE}" id="a2"><File path="audio/second.wav"/></Audio></Clip>
  </Clips></Lanes></Lanes></Arrangement>
</Project>`;
	const wav = (value: number): Blob => new Blob([
		encodeWav([new Float32Array(FRAMES).fill(value)], { sampleRate: SAMPLE_RATE, float: true }) as Uint8Array<ArrayBuffer>,
	], { type: 'audio/wav' });
	if (damaged || metadataEntries || projectEntries) {
		const members: Record<string, Uint8Array> = {
			...(projectEntries ?? { 'project.xml': Buffer.from(projectXml) }),
			...(metadataEntries ?? { 'metadata.xml': Buffer.from('<MetaData><Title>Two stems</Title></MetaData>') }),
			'audio/first.wav': new Uint8Array(await wav(0.25).arrayBuffer()),
			'audio/second.wav': new Uint8Array(await wav(-0.5).arrayBuffer()),
			'devices/foreign.bin': Uint8Array.from([91, 24, 85, 7, 45, 99, 17, 2]),
		};
		const zip = Buffer.from(zipSync(members, { level: 0 }));
		if (damaged) {
			const payload = members[damaged]!;
			const start = zip.indexOf(payload);
			assert.ok(start >= 0);
			const sample = start + Math.floor(payload.length / 2);
			zip[sample] = zip[sample]! ^ 1;
		}
		return new File([zip], 'two-stems.dawproject');
	}
	const archive = await writeDawprojectArchive({
		projectXml, metadataXml: '<MetaData><Title>Two stems</Title></MetaData>',
		files: [
			{ path: 'audio/first.wav', blob: wav(0.25) },
			{ path: 'audio/second.wav', blob: wav(-0.5) },
		],
	});
	Object.defineProperty(archive, 'name', { value: 'two-stems.dawproject' });
	return archive as Blob & { name: string };
}

for (const damage of ['audio/first.wav', 'metadata.xml', 'devices/foreign.bin'] as const) test(`a damaged ${damage} leaves the remaining DAWproject editable`, async () => {
	const committed = new Map<string, number[]>();
	let nextId = 0;
	const fixture = createFixture({ createStableId: prefix => `${prefix}-${++nextId}`, store: {
		estimateStorage: async () => ({ usage: 0, quota: 1_000_000 }),
		beginSourceWrite: async (id: string) => {
			const pcm: number[] = [];
			return {
				write: async (channels: readonly Float32Array[]) => { pcm.push(...channels[0]!); },
				commit: async () => { committed.set(id, pcm); },
				abort: async () => undefined,
			};
		},
		deleteSource: async (id: string) => { committed.delete(id); },
	} });
	const result = await createNativeProjectService(fixture.runtime).openDawproject(await twoSourceArchive({ damaged: damage }));
	assert.ok(result);
	const { project, report } = result;
	assert.deepEqual(fixture.switched, [project.id]);
	assert.equal(project.title, damage === 'metadata.xml' ? 'two-stems' : 'Two stems');
	assert.equal(project.sources.length, 2);
	assert.deepEqual(project.clips.map(clip => {
		assert.ok('timelineStartFrame' in clip && 'durationFrames' in clip);
		return [clip.timelineStartFrame, clip.durationFrames];
	}), [[0, 48], [48_000, 48]]);
	assert.deepEqual(committed.get(project.sources[1]!.id), new Array(FRAMES).fill(-0.5));
	const items = (report as { items: { code: string; data: { path?: string } }[] }).items;
	if (damage === 'audio/first.wav') {
		assert.equal(committed.size, 1);
		assert.ok(items.some(item => item.code === 'dawproject.media-damaged' && item.data.path === damage));
	} else {
		assert.deepEqual(committed.get(project.sources[0]!.id), new Array(FRAMES).fill(0.25));
		const expected = damage === 'metadata.xml' ? 'dawproject.metadata-damaged' : 'dawproject.device-state-damaged';
		assert.ok(items.some(item => item.code === expected && item.data.path === damage));
	}
});

test('a damaged required project document leaves the current project active', async () => {
	const fixture = createFixture();
	const previous = fixture.runtime.getProject();
	await assert.rejects(createNativeProjectService(fixture.runtime).openDawproject(await twoSourceArchive({ damaged: 'project.xml' })), /CRC32/u);
	assert.deepEqual(fixture.switched, []);
	assert.equal(fixture.runtime.getProject(), previous);
});

const METADATA_ONE = Buffer.from('<MetaData><Title>First title</Title></MetaData>');
const METADATA_TWO = Buffer.from('<MetaData><Title>Second title</Title></MetaData>');

const metadataCases: readonly { name: string; issue?: string; members: NonNullable<ArchiveFixtureOptions['metadataEntries']>; title?: string }[] = [
	{ name: 'malformed markup', issue: 'xml', members: { 'metadata.xml': Buffer.from('<MetaData><Title>unclosed') } },
	{ name: 'invalid text encoding', issue: 'encoding', members: { 'metadata.xml': Uint8Array.of(0xff, 0x41) } },
	{ name: 'invalid BOM-marked UTF-16', issue: 'encoding', members: { 'metadata.xml': Uint8Array.of(0xff, 0xfe, 0x3c) } },
	{ name: 'ambiguous case variants', issue: 'ambiguous', members: { 'METADATA.XML': METADATA_ONE, 'Metadata.xml': METADATA_TWO } },
	{ name: 'unsupported root', issue: 'root', members: { 'metadata.xml': Buffer.from('<Export><Title>Wrong title</Title></Export>') } },
	{ name: 'oversized text node', issue: 'xml', members: { 'metadata.xml': Buffer.from(`<MetaData><Comment>${'x'.repeat(1_048_577)}</Comment></MetaData>`) } },
	{ name: 'exact path alongside other case variants', members: { 'metadata.xml': METADATA_ONE, 'METADATA.XML': METADATA_TWO, 'Metadata.xml': METADATA_TWO }, title: 'First title' },
	{ name: 'unique case variant', members: { 'METADATA.XML': METADATA_TWO }, title: 'Second title' },
	{ name: 'no metadata member', members: {}, title: 'two-stems' },
];

for (const { name, issue, members, title } of metadataCases) test(`DAWproject optional metadata handles ${name}`, async () => {
	let nextId = 0;
	const fixture = createFixture({ createStableId: prefix => `${prefix}-${++nextId}` });
	const service = createNativeProjectService(fixture.runtime);
	const result = await service.openDawproject(await twoSourceArchive({ metadataEntries: members }));
	assert.ok(result);
	assert.equal(result.project.title, title ?? 'two-stems');
	assert.equal(result.project.sources.length, 2);
	assert.equal(result.project.clips.length, 2);
	assert.deepEqual(fixture.switched, [result.project.id]);
	const report = result.report as { items: { code: string; data: { path?: string; reason?: string } }[] };
	assert.deepEqual(report.items.filter(item => item.code.startsWith('dawproject.metadata-')).map(item => item.data),
		issue ? [{ path: 'metadata.xml', reason: issue }] : []);
});

const requiredProjectCases: readonly { reason: string; members: NonNullable<ArchiveFixtureOptions['projectEntries']>; diagnostic: RegExp }[] = [
	{ reason: 'malformed', members: { 'project.xml': Buffer.from('<Project><Structure>') }, diagnostic: /unclosed/u },
	{ reason: 'undecodable', members: { 'project.xml': Uint8Array.of(0xff, 0x41) }, diagnostic: /UTF-8|encoded data/iu },
	{ reason: 'ambiguous', members: { 'PROJECT.XML': Buffer.from('<Project/>'), 'Project.xml': Buffer.from('<Project/>') }, diagnostic: /Ambiguous DAWproject entry path: project\.xml/u },
];

for (const { reason, members, diagnostic } of requiredProjectCases) test(`a required DAWproject document with ${reason} input leaves the current project active`, async () => {
	const fixture = createFixture();
	const previous = fixture.runtime.getProject();
	await assert.rejects(createNativeProjectService(fixture.runtime).openDawproject(await twoSourceArchive({ projectEntries: members })), diagnostic);
	assert.deepEqual(fixture.switched, []);
	assert.equal(fixture.runtime.getProject(), previous);
});

test('a second embedded source write failure rolls back the first and a retry imports both', async () => {
	const committed = new Map<string, number>();
	const deleted: string[] = [];
	const aborted: string[] = [];
	const committedOrder: string[] = [];
	const failure = new Error('second source storage failed');
	let writes = 0;
	const nextIdByPrefix = new Map<string, number>();
	const fixture = createFixture({
		createStableId: (prefix) => {
			const nextId = (nextIdByPrefix.get(prefix) ?? 0) + 1;
			nextIdByPrefix.set(prefix, nextId);
			return `${prefix}-${nextId}`;
		},
		store: {
			estimateStorage: async () => ({ usage: 0, quota: 1_000_000 }),
			beginSourceWrite: async (sourceId) => {
				let pending: number | null = null;
				return {
					write: async (channels) => {
						writes += 1;
						pending = channels[0]?.[0] ?? null;
						if (writes === 2) throw failure;
					},
					commit: async () => {
						if (pending === null) throw new Error('The source has no pending audio.');
						committed.set(sourceId, pending);
						committedOrder.push(sourceId);
					},
					abort: async () => { pending = null; aborted.push(sourceId); },
				};
			},
			deleteSource: async (sourceId) => { committed.delete(sourceId); deleted.push(sourceId); },
		},
	});
	const previousProject = fixture.runtime.getProject();
	const service = createNativeProjectService(fixture.runtime);
	const archive = await twoSourceArchive();

	await assert.rejects(service.openDawproject(archive), (error: unknown) => error === failure);
	assert.deepEqual(committedOrder, ['source-1'], 'the first source committed before the second write');
	assert.deepEqual(aborted, ['source-2'], 'the failed source transaction was aborted');
	assert.deepEqual(deleted, ['source-1'], 'the earlier committed source was rolled back');
	assert.equal(committed.size, 0, 'no imported source survives the failure');
	assert.equal(fixture.runtime.getProject(), previousProject, 'the open project remains active');
	assert.deepEqual(fixture.switched, []);
	assert.equal(fixture.state.importing, false);

	const result = await service.openDawproject(archive);
	assert.ok(result);
	assert.equal(result.project.title, 'Two stems');
	assert.equal(result.project.sources.length, 2);
	assert.equal(result.project.clips.length, 2);
	assert.deepEqual(result.project.sources.map((source) => source.id), ['source-3', 'source-4']);
	assert.deepEqual([...committed.entries()], [['source-3', 0.25], ['source-4', -0.5]]);
	assert.deepEqual(fixture.switched, [result.project.id]);
	assert.equal(fixture.runtime.getProject(), result.project);
	assert.equal(fixture.state.importing, false);
});
