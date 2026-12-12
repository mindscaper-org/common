/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectSourceBinRuntimeHandlers } from '../src/common/editor/commands/project-source-bin-runtime.js';
import { createMidiTrack } from '../src/common/editor/midi-factory.ts';
import { commandFixture, countArrayReads, countPropertyReads } from './helpers/round3-command-fixtures.ts';

const handlers = createProjectSourceBinRuntimeHandlers(() => undefined);

void test('moving timeline material to the bin indexes requested IDs and linked item membership once', context => {
	for (const unrelatedMidiOwner of [false, true]) for (const property of ['id', 'avLinkId']) {
		const project = commandFixture();
		if (unrelatedMidiOwner) project.tracks.push({ ...createMidiTrack({ id: 'unmoved-midi' }), clipIds: [] });
		for (let index = 0; index < project.clips.length; index += 1) project.clips[index]!.avLinkId = `pair-${String(Math.floor(index / 2))}`;
		const ids = project.clips.map(clip => clip.id);
		const reads = countPropertyReads(project.clips, property);
		handlers['project-bin/move-from-timeline'](project, { clipIds: ids });
		context.diagnostic(`120-clip bin move ${property}, unrelated MIDI=${String(unrelatedMidiOwner)}: ${String(reads())} reads`);
		assert.ok(reads() <= 120 * 12, String(reads()));
		assert.equal(project.clips.length, 0);
		assert.equal(project.projectBin.clips.length, 120);
		assert.equal(project.projectBin.clips[1]!.binItemId, 'clip-0');
	}
});

void test('bin move retains its selected material instead of filtering it again before normalization', context => {
	const project = commandFixture();
	const originalClips = project.clips;
	const originalFilter = Array.prototype.filter;
	let visits = 0;
	Array.prototype.filter = function (predicate: (value: unknown, index: number, array: unknown[]) => unknown, thisArg: unknown) {
		if (this === originalClips) visits += this.length;
		return originalFilter.call(this, predicate, thisArg);
	};
	try { handlers['project-bin/move-from-timeline'](project, { clipIds: ['clip-0'] }); }
	finally { Array.prototype.filter = originalFilter; }
	context.diagnostic(`one bin move in 120 clips: ${String(visits)} top-level filter visits`);
	assert.equal(visits, 240);
	assert.equal(project.clips.length, 119);
	assert.equal(project.projectBin.clips[0]!.id, 'clip-0');
});

void test('bin move preserves one-hop selection and authored item order', () => {
	const project = commandFixture(4);
	project.clips[0]!.groupId = 'group';
	project.clips[1]!.groupId = 'group';
	project.clips[1]!.avLinkId = 'link';
	project.clips[2]!.avLinkId = 'link';
	handlers['project-bin/move-from-timeline'](project, { clipIds: ['clip-0'] });
	assert.deepEqual(project.projectBin.clips.map(clip => clip.id), ['clip-0', 'clip-1']);
	assert.deepEqual(project.clips.map(clip => clip.id), ['clip-2', 'clip-3']);
	assert.equal(project.projectBin.clips[1]!.binItemId, 'clip-1');

});

void test('replacing media without dropping a clip leaves timeline track assignments intact', (context) => {
	const clipCount = 2_400;
	const project = commandFixture(clipCount, 24);
	const source = project.sources[0]!;
	const other = { ...source, id: 'unaffected', storageKey: 'unaffected' };
	const replacement = { ...source, id: 'replacement', storageKey: 'replacement' };
	project.sources.push(other, replacement);
	for (const clip of project.clips.slice(1)) clip.sourceId = other.id;
	const bin = { ...project.clips[0]!, id: 'bin-clip', binItemId: 'original-item' };
	project.projectBin.clips.push(bin);
	const trackMembership = project.tracks.map((track) => {
		const membership = countArrayReads(track.clipIds);
		track.clipIds = membership.array;
		return membership;
	});
	handlers['project-bin/replace-media'](project, {
		clipId: bin.id,
		replacements: [{ oldSourceId: source.id, newSourceId: replacement.id }],
		templates: [{ ...bin, id: 'template', sourceId: replacement.id, binItemId: 'replacement-item' }],
		shortfallMode: 'keep-spacing',
	});
	assert.equal(project.clips.length, clipCount);
	assert.equal(project.clips[0]?.sourceId, replacement.id);
	assert.equal(project.projectBin.clips[0]?.sourceId, replacement.id);
	const visits = trackMembership.reduce((total, membership) => total + membership.reads(), 0);
	context.diagnostic(`${String(visits)} track membership reads for ${String(clipCount)} retained clips`);
	assert.equal(visits, 0);
	for (const [index, track] of project.tracks.entries()) assert.equal(track.clipIds, trackMembership[index]?.array);
});
