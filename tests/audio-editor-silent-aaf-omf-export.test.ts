/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { readAafCompound } from '../src/common/editor/aaf-compound-reader.ts';
import { parseAafDocument } from '../src/common/editor/aaf-import.ts';
import { AafObjectTable } from '../src/common/editor/aaf-object-table.ts';
import { createExportActionGroup } from '../src/common/editor/controller/export/export-action-group.ts';
import { readOmfBento } from '../src/common/editor/omf-bento.ts';
import { parseOmfDocument } from '../src/common/editor/omf-import.ts';
import { projectDurationFrames } from '../src/common/editor/project.js';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { dataViewOf } from '../src/common/foundation/data-view.ts';

const SAMPLE_RATE = 48_000;
const FIRST_END = 72_003;
const SECOND_END = 123_457;

for (const [format, method, parse, inspect] of [
	['aaf', 'exportAaf', parseAafDocument, aafFillerTracks],
	['omf', 'exportOmf', parseOmfDocument, omfFillerTracks],
] as const) {
	void test(`${format.toUpperCase()} saves exact silent slots when every audio clip is on an inaudible track`, async context => {
		const saved: File[] = [];
		const actions = exportActions(fixture(), saved);
		const result = await actions[method]();
		assert.ok(result);
		assert.equal(saved.length, 1);
		const [file] = saved;
		assert.ok(file);
		const bytes = new Uint8Array(await file.arrayBuffer());
		assert.deepEqual(inspect(bytes), [['First muted', FIRST_END], ['Second muted', SECOND_END]]);
		assert.deepEqual(parse(bytes).media, []);
		assert.equal(result.report.items.some(item => item.code === `${format}.silent-track-omitted`), false);
		assert.deepEqual(result.report.items.filter(item => item.code === `${format}.silent-track-preserved`)
			.map(item => [item.scope.id, item.disposition, item.data.durationFrames]), [
			['first', 'preserved', FIRST_END], ['second', 'preserved', SECOND_END],
		]);

		const { controller, store } = await controllerSession(context);
		const reopened = await controller.actions.project.openInterchange(file);
		assert.ok(reopened);
		const project = clipboardProject(reopened.project);
		assert.deepEqual(project.tracks.map(track => track.name), ['First muted', 'Second muted']);
		assert.equal(project.clips.length, 0);
		assert.equal(project.sources.length, 0);
		assert.equal((await store.listSources()).length, 0);
		assert.equal(projectDurationFrames(project), 0);
	});

	void test(`${format.toUpperCase()} keeps its existing mixed and unsupported audible delivery behavior`, async () => {
		const mixed = await exportActions(fixture({ muted: false }), [], true)[method]();
		assert.ok(mixed);
		const reopened = parse(mixed.bytes);
		assert.deepEqual(reopened.tracks.map(track => [track.name, track.clips.length]), [['Second audible', 1]]);
		assert.equal(reopened.media.length, 1);
		assert.ok(mixed.report.items.some(item => item.code === `${format}.silent-track-omitted`));
		assert.ok(!mixed.report.items.some(item => item.code === `${format}.silent-track-preserved`));

		const unsupported = await exportActions(fixture({ muted: false, channels: 4 }), [])[method]();
		assert.ok(unsupported);
		assert.ok(unsupported.report.items.some(item => item.code === `${format}.multichannel-source-omitted`));
		assert.ok(!unsupported.report.items.some(item => item.code === `${format}.silent-track-preserved`));
	});
}

function fixture({ muted = true, channels = 1 } = {}) {
	const sources = [createAudioSource({ id: 'one', name: 'one.wav', sampleRate: SAMPLE_RATE, frameCount: 48_000, channelCount: 1 }),
		createAudioSource({ id: 'two', name: 'two.wav', sampleRate: SAMPLE_RATE, frameCount: 48_000, channelCount: channels })];
	const clips = [createAudioClip({ id: 'first-clip', sourceId: 'one', timelineStartFrame: FIRST_END - 48_000,
		durationFrames: 48_000, sourceDurationFrames: 48_000 }),
	createAudioClip({ id: 'second-clip', sourceId: 'two', timelineStartFrame: SECOND_END - 48_000,
		durationFrames: 48_000, sourceDurationFrames: 48_000 })];
	return createSoundscaperProject({ id: 'silent-composition', title: 'Arrangement', sampleRate: SAMPLE_RATE, sources, clips, tracks: [
		createAudioTrack({ id: 'first', name: 'First muted', mute: true, clipIds: ['first-clip'] }),
		createAudioTrack({ id: 'second', name: muted ? 'Second muted' : 'Second audible', mute: muted, clipIds: ['second-clip'] }),
		createAudioTrack({ id: 'empty', name: 'No authored audio' }),
	] });
}

function exportActions(project: ReturnType<typeof fixture>, saved: File[], readAudible = false) {
	return createExportActionGroup({ getProject: () => project, state: {}, persistSetting: () => undefined, handleExportAction: () => undefined,
		fileService: { saveFile: request => {
			assert.ok(request.blob instanceof Blob && typeof request.suggestedName === 'string');
			saved.push(new File([request.blob], request.suggestedName));
		} },
		store: { loadMediaAsset: async () => null, async *readSourceChunks(id) {
			assert.ok(readAudible, `silent export read PCM from ${id}`);
			assert.equal(id, 'two');
			yield [new Float32Array(48_000).fill(.25)];
		} },
	});
}

function aafFillerTracks(bytes: Uint8Array): readonly [string, number][] {
	const file = new AafObjectTable(readAafCompound(bytes));
	const root = file.object('/');
	const header = file.ref(root, 2);
	assert.ok(header);
	const content = file.ref(header, 0x3b03);
	assert.ok(content);
	assert.equal(file.refs(content, 0x1902).length, 0);
	const mobs = file.refs(content, 0x1901);
	assert.deepEqual(mobs.map(mob => mob.classCode), [0x35]);
	const [composition] = mobs;
	assert.ok(composition);
	return file.refs(composition, 0x4403).flatMap(slot => {
		const segment = file.ref(slot, 0x4803);
		assert.ok(segment);
		if (segment.classCode === 0x14) return [];
		assert.equal(segment.classCode, 0x0f);
		assert.deepEqual(file.rate(slot, 0x4b01), { num: SAMPLE_RATE, den: 1 });
		const [filler] = file.refs(segment, 0x1001);
		assert.ok(filler?.classCode === 0x09);
		assert.equal(file.integer(segment, 0x0202), file.integer(filler, 0x0202));
		return [[file.text(slot, 0x4802), file.integer(filler, 0x0202)]];
	});
}

function omfFillerTracks(bytes: Uint8Array): readonly [string, number][] {
	const file = readOmfBento(bytes);
	assert.equal(file.refs(1, 'OMFI:HEAD:MediaData', true).length, 0);
	const mobs = file.refs(1, 'OMFI:HEAD:Mobs', true);
	assert.deepEqual(mobs.map(mob => file.text(mob, 'OMFI:OOBJ:ObjClass')), ['CMOB']);
	const [composition] = mobs;
	assert.ok(composition);
	return file.refs(composition, 'OMFI:MOBJ:Slots', true).flatMap(slot => {
		const [segment] = file.refs(slot, 'OMFI:MSLT:Segment');
		const [description] = file.refs(slot, 'OMFI:MSLT:TrackDesc');
		assert.ok(segment && description);
		if (file.text(segment, 'OMFI:OOBJ:ObjClass') === 'TCCP') return [];
		assert.equal(file.text(segment, 'OMFI:OOBJ:ObjClass'), 'SEQU');
		const rate = file.value(slot, 'OMFI:MSLT:EditRate');
		assert.ok(rate);
		const value = dataViewOf(rate);
		assert.deepEqual([value.getInt32(0, file.dataLittleEndian), value.getInt32(4, file.dataLittleEndian)], [SAMPLE_RATE, 1]);
		const [filler] = file.refs(segment, 'OMFI:SEQU:Components', true);
		assert.ok(filler);
		assert.equal(file.text(filler, 'OMFI:OOBJ:ObjClass'), 'FILL');
		assert.equal(file.integer(segment, 'OMFI:CPNT:Length'), file.integer(filler, 'OMFI:CPNT:Length'));
		return [[file.text(description, 'OMFI:TRKD:TrackName'), file.integer(filler, 'OMFI:CPNT:Length')]];
	});
}
