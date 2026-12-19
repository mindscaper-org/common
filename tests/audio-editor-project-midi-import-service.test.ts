/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { readMidiClip } from '../src/common/editor/midi-model.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { soundcraftMidiSession, ardourMidiSession, ardourMidiBytes, ardourMidiSessionWithSecondSource } from './helpers/project-midi-import-fixtures.ts';
import type { MidiSourceRecipe } from '../src/common/editor/storage/midi-source.ts';

function ids() { let id = 0; return (prefix: string) => `${prefix}-${++id}`; }
function soundcraft() {
	const session = soundcraftMidiSession();
	return new File([JSON.stringify({ ...session, tracks: [session.tracks[1]] })], 'notes.scraft');
}

for (const format of ['ardour', 'scraft'] as const) test(`${format} persists MIDI recipes before activation`, async () => {
	const recipes: MidiSourceRecipe[] = [];
	const fixture = createFixture({ createStableId: ids() });
	const activate = fixture.runtime.switchProject;
	const runtime: typeof fixture.runtime = { ...fixture.runtime,
		switchProject: async (project, options) => { assert.equal(recipes.length, 1); await activate(project, options); } };
	fixture.runtime.store.writeMidiSource = async (_id, recipe) => { recipes.push(recipe); return { channelCount: 1, chunkFrames: 1024 }; };
	const result = await createNativeProjectService(runtime).openInterchange(format === 'ardour'
		? new File([ardourMidiSession()], 'notes.ardour') : soundcraft(), { mediaFiles: [new File([ardourMidiBytes()], 'keys.mid')] });
	assert.ok(result);
	assert.equal(recipes[0]?.data.notes[0]?.pitch, 64);
	assert.equal(readMidiClip(result.project.clips[0])?.notes[0]?.channel, 2);
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
	assert.equal(fixture.state.importing, false);
});

test('MIDI activation failure and cancellation after recipe persistence remove staged sources', async () => {
	for (const cancel of [false, true]) {
		const fixture = createFixture({ createStableId: ids(), switchProject: async () => { throw new Error('activation failed'); } });
		fixture.runtime.store.writeMidiSource = async () => {
			if (cancel) fixture.projectGeneration.activate('replacement');
			return { channelCount: 1, chunkFrames: 1024 };
		};
		await assert.rejects(createNativeProjectService(fixture.runtime).openInterchange(soundcraft()), cancel ? /stale|changed|project|abort/iu : /activation failed/u);
		assert.equal(fixture.deletedSources.length, 1);
		assert.equal(fixture.state.importing, false);
	}
});

test('ambiguous MIDI companion filenames retain offline edits without inventing notes', async () => {
	const fixture = createFixture({ createStableId: ids() });
	const file = new File([ardourMidiBytes()], 'keys.mid');
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([ardourMidiSession()], 'notes.ardour'), { mediaFiles: [file, file] });
	assert.ok(result);
	assert.equal(readMidiClip(result.project.clips[0]), null);
	const clip = result.project.clips[0]!;
	assert.ok('sourceStartFrame' in clip);
	assert.equal(clip.sourceStartFrame, 24000);
	assert.ok(result.report.items.some(item => item.disposition === 'missing'));
});

test('a malformed matching Ardour MIDI companion can be resolved through a valid declared alias', async () => {
	const fixture = createFixture({ createStableId: ids() });
	fixture.runtime.store.writeMidiSource = async () => ({ channelCount: 1, chunkFrames: 1024 });
	const malformed = new File([ardourMidiBytes().subarray(0, 20)], 'keys.mid');
	const alias = new File([ardourMidiBytes()], 'midifiles/keys.mid');
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([ardourMidiSession()], 'notes.ardour'), { mediaFiles: [malformed, alias] });
	assert.ok(result);
	assert.deepEqual(result.companionFiles, [malformed, alias]);
	assert.equal(readMidiClip(result.project.clips[0])?.notes[0]?.pitch, 64);
	assert.ok(!result.report.items.some(item => item.disposition === 'missing'));
});

for (const kind of ['malformed', 'too large'] as const) test(`an Ardour session opens with one ${kind} MIDI companion and one playable companion`, async () => {
	const fixture = createFixture({ createStableId: ids() });
	const sources: MidiSourceRecipe[] = [];
	fixture.runtime.store.writeMidiSource = async (_id, recipe) => {
		sources.push(recipe);
		return { channelCount: 1, chunkFrames: 1024 };
	};
	const unavailable = kind === 'malformed' ? ardourMidiBytes().subarray(0, 20) : new Uint8Array(16 * 1024 * 1024 + 1);
	const result = await createNativeProjectService(fixture.runtime).openInterchange(
		new File([ardourMidiSessionWithSecondSource()], 'notes.ardour'), {
			mediaFiles: [new File([unavailable], 'keys.mid'), new File([ardourMidiBytes()], 'other.mid')],
		});
	assert.ok(result);
	assert.equal(sources.length, 1);
	const [offline, playable] = result.project.clips;
	assert.ok(offline && 'timelineStartFrame' in offline && 'sourceStartFrame' in offline && 'durationFrames' in offline);
	assert.deepEqual([offline.timelineStartFrame, offline.sourceStartFrame, offline.durationFrames], [48000, 24000, 48000]);
	assert.equal(readMidiClip(offline), null);
	assert.equal(readMidiClip(playable)?.notes[0]?.pitch, 64);
	const diagnostic = result.report.items.find(item => item.code === 'ardour.media-missing');
	assert.equal(diagnostic?.scope.id, offline.sourceId);
	assert.equal(diagnostic?.severity, 'warning');
});

test('a missing Ardour MIDI source record preserves the cut without opening an unrelated matching filename', async () => {
	const fixture = createFixture({ createStableId: ids() });
	fixture.runtime.store.writeMidiSource = async () => ({ channelCount: 1, chunkFrames: 1024 });
	const xml = ardourMidiSessionWithSecondSource().replace('<Source id="10" name="keys.mid" type="midi"/>', '');
	const unrelated = new File([ardourMidiBytes()], 'Missing Ardour MIDI source 10');
	const companion = new File([ardourMidiBytes()], 'other.mid');
	const result = await createNativeProjectService(fixture.runtime).openInterchange(
		new File([xml], 'notes.ardour'), { mediaFiles: [unrelated, companion] });
	assert.ok(result);
	assert.deepEqual(result.companionFiles, [companion]);
	const [offline, playable] = result.project.clips;
	assert.ok(offline && 'timelineStartFrame' in offline && 'sourceStartFrame' in offline && 'durationFrames' in offline);
	assert.deepEqual([offline.timelineStartFrame, offline.sourceStartFrame, offline.durationFrames], [48000, 24000, 48000]);
	assert.equal(readMidiClip(offline), null);
	assert.equal(readMidiClip(playable)?.notes[0]?.pitch, 64);
	assert.equal(result.report.items.find(item => item.scope.id === offline.sourceId)?.data.missingSourceRecord, true);
});
