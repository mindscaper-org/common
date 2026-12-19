/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { initializeAup3Database, prepareAup3PortableExport, writeAup3Document } from '../src/common/editor/aup3-database.ts';
import { createAup3ProjectDocument } from '../src/common/editor/aup3-profile.ts';
import { initializeAup4Database, prepareAup4PortableExport, writeAup4Document } from '../src/common/editor/aup4-database.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { createAup4ExportPlan } from '../src/common/editor/aup4-export.js';
import { createAup4ProjectTree } from '../src/common/editor/aup4-profile.js';
import { audacityXmlAttribute, audacityXmlAttributes, audacityXmlChildren, encodeAudacityBinaryXml } from '../src/common/editor/audacity-binary-xml.js';
import { parseScapeProjectDocument, serializeScapeProjectDocument } from '../src/common/editor/scape-project-document.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { SQL } from './helpers/aup4-database-harness.js';

type Generation = 'aup3' | 'aup4';
type FixtureProject = Parameters<typeof createAup4ExportPlan>[0];
const SAMPLE_RATE = 48_000;
const SIGNED_START = -0.123456789012345;
const EXACT_END = 0.5000095;
const GENERATIONS = ['aup3', 'aup4'] as const;
const xmlAttributes = audacityXmlAttributes as unknown as (node: unknown, name: string) => { value: unknown }[];

for (const source of GENERATIONS) for (const target of GENERATIONS) {
	void test(`${source} import preserves signed label timing through Scape save and ${target} export`, async () => {
		const imported = await importFixture(source);
		const saved = parseScapeProjectDocument(serializeScapeProjectDocument(imported.project)) as typeof imported.project;
		const [crossing, after] = saved.timelineAnnotations;
		assert.ok(crossing && after && crossing.kind === 'region' && crossing.anchor === 'sample');
		assert.deepEqual(saved.timelineAnnotations.map(cue => cue.name), ['Crossing cue', 'Positive cue']);
		assert.deepEqual([crossing.startFrame, crossing.endFrame], [0, 24_000]);
		assert.deepEqual(saved.selection.annotationIds, source === 'aup3' ? [crossing.id, after.id] : [crossing.id]);

		const project = {
			...saved,
			timelineAnnotations: [{ ...crossing, name: 'Renamed cue' }, after],
			selection: { ...saved.selection, annotationIds: [after.id] },
		};
		const root = exportProject(target, project);
		assert.deepEqual(labelTiming(root), [['Renamed cue', SIGNED_START, EXACT_END], ['Positive cue', .75, .75]]);
		const reopened = await decodeAudacityProjectTree(root, async () => null, { sourceGeneration: target });
		const [region, point] = reopened.project.timelineAnnotations;
		assert.ok(region?.kind === 'region' && region.anchor === 'sample' && point);
		assert.deepEqual([region.startFrame, region.endFrame], [0, 24_000]);
		assert.deepEqual(reopened.project.selection.annotationIds, target === 'aup4' ? [point.id] : []);
	});
}

void test('native label export honors edits, new identities, and changed sample rates', async () => {
	const { project } = await importFixture('aup4');
	const [crossing] = project.timelineAnnotations;
	const copy = { ...structuredClone(crossing), id: 'copy', name: 'Copy' };
	const moved = { ...crossing, name: 'Moved cue', startFrame: 12_000, endFrame: 36_000 };
	const resized = { ...crossing, endFrame: 12_000 };
	assert.deepEqual(labelTiming(exportProject('aup4', { ...project, timelineAnnotations: [copy, moved] })), [
		['Copy', 0, .5], ['Moved cue', .25, .75],
	]);
	assert.deepEqual(labelTiming(exportProject('aup3', { ...project, timelineAnnotations: [resized] })), [
		['Crossing cue', 0, .25],
	]);
	assert.deepEqual(labelTiming(exportProject('aup4', { ...project, sampleRate: 96_000, timelineAnnotations: [crossing] })), [
		['Crossing cue', 0, .25],
	]);
});

void test('a positive sub-sample end keeps its exact native timing and its one-sample editing span', async () => {
	const tinyEnd = 1 / (SAMPLE_RATE * 4);
	const { project } = await importFixture('aup4', tinyEnd);
	const [cue] = project.timelineAnnotations;
	assert.ok(cue?.kind === 'region' && cue.anchor === 'sample');
	assert.deepEqual([cue.startFrame, cue.endFrame], [0, 1]);
	assert.deepEqual(labelTiming(exportProject('aup3', project)), [
		['Crossing cue', SIGNED_START, tinyEnd], ['Positive cue', .75, .75],
	]);
});

async function importFixture(generation: Generation, crossingEnd = EXACT_END) {
	const project = createSoundscaperProject({
		id: 'origin-crossing', sampleRate: SAMPLE_RATE,
		tracks: [{ type: 'label', id: 'cues', name: 'Cues', labels: [
			{ id: 'before', title: 'Before origin', startFrame: 0, endFrame: 0 },
			{ id: 'crossing', title: 'Crossing cue', startFrame: 0, endFrame: 24_000 },
			{ id: 'point', title: 'Positive cue', startFrame: 36_000, endFrame: 36_000 },
		] }],
		selection: { trackIds: generation === 'aup3' ? ['cues'] : [] },
	});
	const { document, root } = createNativeDocument(generation, project);
	const [before, crossing] = readLabels(root);
	for (const [label, start, end] of [[before, -2, -1], [crossing, SIGNED_START, crossingEnd]] as const) {
		const [startAttr] = xmlAttributes(label, 't');
		const [endAttr] = xmlAttributes(label, 't1');
		assert.ok(startAttr && endAttr);
		startAttr.value = start;
		endAttr.value = end;
	}
	if (generation === 'aup4') {
		const [selected] = xmlAttributes(crossing, 'isSelected');
		assert.ok(selected);
		selected.value = true;
	}
	return decodeAudacityProjectTree(portableRoot(generation, document), async () => null, { sourceGeneration: generation });
}

function exportProject(generation: Generation, project: FixtureProject): unknown {
	return portableRoot(generation, createNativeDocument(generation, createAup4ExportPlan(project).project).document);
}

function createNativeDocument(generation: Generation, project: FixtureProject) {
	if (generation === 'aup4') {
		const root = createAup4ProjectTree(project);
		return { document: root, root };
	}
	const { document } = createAup3ProjectDocument(project);
	const entry = document.roots.find(candidate => candidate.kind === 'node' && candidate.node.name === 'project');
	assert.ok(entry?.kind === 'node');
	return { document, root: entry.node };
}

function portableRoot(generation: Generation, document: unknown): unknown {
	const bytes = encodeAudacityBinaryXml(document);
	const database = new SQL.Database();
	try {
		if (generation === 'aup3') {
			initializeAup3Database(database);
			writeAup3Document(database, bytes, { autosave: false });
			prepareAup3PortableExport(database);
		} else {
			initializeAup4Database(database);
			writeAup4Document(database, bytes, { autosave: false });
			prepareAup4PortableExport(database);
		}
		const reopened = new SQL.Database(database.export());
		try {
			const validation = generation === 'aup3' ? prepareAup3PortableExport(reopened) : prepareAup4PortableExport(reopened);
			assert.ok(validation.document);
			return validation.document.root;
		} finally { reopened.close(); }
	} finally { database.close(); }
}

function readLabels(root: unknown): unknown[] {
	return (audacityXmlChildren(root, 'labeltrack') as unknown[]).flatMap(track => audacityXmlChildren(track, 'label') as unknown[]);
}

function labelTiming(root: unknown): unknown[][] {
	return readLabels(root).map(label => ['title', 't', 't1'].map(name => audacityXmlAttribute(label, name)));
}
