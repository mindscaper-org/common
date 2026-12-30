/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { readOmfBento } from '../src/common/editor/omf-bento.ts';
import { createOmfExport } from '../src/common/editor/omf-export.ts';
import { parseOmfDocument } from '../src/common/editor/omf-import.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createSoundscaperProject, validateSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';
import { dataViewOf } from '../src/common/foundation/data-view.ts';

test('ordinary OMF export and import preserve off-grid 96 kHz trims at a 48 kHz composition rate', async context => {
	const saves: File[] = [];
	const { controller, store } = await controllerSession(context, {
		fileService: { ...createAudioEditorFileService(), saveFile: async request => {
			assert.ok(request && 'purpose' in request && 'blob' in request && 'suggestedName' in request);
			assert.equal(request.purpose, 'interchange');
			assert.ok(request.blob instanceof Blob);
			const name = request.suggestedName;
			assert.ok(typeof name === 'string');
			saves.push(new File([request.blob], name, { type: request.blob.type }));
			return { method: 'blob', fileName: name, size: request.blob.size };
		} },
	});
	const source = createAudioSource({ id: 'source', name: 'Voice.wav', sampleRate: 96_000, frameCount: 2048, channelCount: 1 });
	const writer = await store.beginSourceWrite(source.storageKey, source);
	await writer.write([createFixtureSamples(2048, (frame) => [0, .25, -.25, .75][frame % 4]!)]);
	await writer.commit();
	const clips = [1, 3, 2].map((sourceStartFrame, index) => createAudioClip({
		id: `clip-${index}`, title: `Take ${index}`, sourceId: source.id, timelineStartFrame: 1 + index * 480,
		durationFrames: 480, sourceStartFrame, sourceDurationFrames: 960,
	}));
	const project = createSoundscaperProject({ id: 'trim-clocks', title: 'Mixed clock trims', sampleRate: 48_000, sources: [source],
		clips, tracks: [createAudioTrack({ id: 'audio', name: 'Voice', clipIds: clips.map(clip => clip.id) })] });
	await store.saveProject(project);
	await controller.actions.project.open(project);
	const exported = await controller.actions.export.exportOmf();
	assert.ok(exported && saves.length === 1 && saves[0]);
	const bytes = new Uint8Array(await saves[0].arrayBuffer());
	assert.deepEqual(bytes, exported.bytes);
	const document = parseOmfDocument(bytes);
	assert.deepEqual(document.tracks[0]?.clips.map(clip => clip.sourceStart), [{ num: 1, den: 96_000 }, { num: 1, den: 32_000 }, { num: 1, den: 48_000 }]);
	assert.equal(document.media.length, 1);
	assert.ok(!exported.report.items.some(item => item.code === 'omf.source-offset-rounded'));
	const bento = readOmfBento(bytes);
	const primary = bento.refs(1, 'OMFI:HEAD:PrimaryMobs', true)[0]!;
	const [lane] = bento.refs(primary, 'OMFI:MOBJ:Slots', true);
	assert.ok(lane);
	const sequence = bento.refs(lane, 'OMFI:MSLT:Segment')[0]!;
	const cuts = bento.refs(sequence, 'OMFI:SEQU:Components', true).filter(id => bento.text(id, 'OMFI:OOBJ:ObjClass') === 'SCLP');
	assert.deepEqual(cuts.map(id => bento.integer(id, 'OMFI:SCLP:StartTime')), [0, 1, 1]);
	const heads = cuts.map(id => bento.value(id, 'OMFI:SCLP:SourceID'));
	assert.deepEqual(heads[0], heads[1], 'off-grid offsets on the same phase reuse a source link');
	assert.notDeepEqual(heads[0], heads[2], 'the exact trim still uses the original direct master link');
	const phaseMob = bento.refs(1, 'OMFI:HEAD:Mobs', true).find(id => Buffer.from(bento.value(id, 'OMFI:MOBJ:MobID')!).equals(Buffer.from(heads[0]!)));
	assert.ok(phaseMob);
	const phaseSlot = bento.refs(phaseMob, 'OMFI:MOBJ:Slots', true)[0]!;
	const phaseClip = bento.refs(phaseSlot, 'OMFI:MSLT:Segment')[0]!;
	const phaseRate = bento.value(phaseSlot, 'OMFI:MSLT:EditRate')!;
	assert.equal(dataViewOf(phaseRate).getUint32(0, true), 96_000);
	assert.equal(bento.integer(phaseClip, 'OMFI:SCLP:StartTime'), 1);
	assert.equal(bento.refs(1, 'OMFI:HEAD:MediaData', true).length, 1);
	await controller.actions.project.importFiles(saves);
	const reopened = controller.project;
	assert.ok(validateSoundscaperProject(reopened));
	assert.equal(reopened.sampleRate, 48_000);
	assert.equal(reopened.sources[0]?.sampleRate, 96_000);
	assert.deepEqual(reopened.clips.map(clip => [clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames]),
		[[1, 480, 1, 960], [481, 480, 3, 960], [961, 480, 2, 960]]);
});

test('OMF exact native links keep 44.1 kHz trims and a single linked WAV identity', () => {
	const source = { id: 'media', name: 'Audio.wav', kind: 'audio', sampleRate: 44_100, frameCount: 4000, channelCount: 1 };
	const clips = [1, 148, 147].map((sourceStartFrame, index) => ({
		id: `clip-${index}`, kind: 'audio', sourceId: source.id, timelineStartFrame: index * 480,
		durationFrames: 480, sourceStartFrame,
	}));
	const result = createOmfExport({ project: { sampleRate: 48_000, sources: [source], clips,
		tracks: [{ id: 'audio', type: 'audio', clipIds: clips.map(clip => clip.id) }],
	} });
	const document = parseOmfDocument(result.bytes);
	assert.deepEqual(document.tracks[0]?.clips.map(clip => clip.sourceStart), [{ num: 1, den: 44_100 }, { num: 37, den: 11_025 }, { num: 1, den: 300 }]);
	assert.deepEqual(document.media.map(media => [media.path, media.sampleRate, media.blob]), [['Audio.wav', 44_100, undefined]]);
	assert.ok(!result.report.items.some(item => item.code === 'omf.source-offset-rounded'));
});
