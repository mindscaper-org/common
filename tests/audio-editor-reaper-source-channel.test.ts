/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { parseReaperDocument } from '../src/common/editor/reaper-import.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { reaperSession } from './helpers/reaper-import-fixture.ts';

test('REAPER materializes independent mono left and right views of one stereo companion', async () => {
	const session = reaperSession().replace('CHANMODE 0', 'CHANMODE 3').replace('    >\n  >', `    >
    <ITEM
      POSITION 1.5
      LENGTH 0.25
      SOFFS 0.125
      CHANMODE 4
      <SOURCE WAVE
        FILE "Audio Files/voice.wav"
      >
    >
  >`);
	const stereo = new File([Uint8Array.from(encodeWav([
		new Float32Array(48000).fill(.25), new Float32Array(48000).fill(-.5),
	], { sampleRate: 48000, float: true }))], 'voice.wav');
	let next = 0;
	const fixture = createFixture({ createStableId: prefix => `${prefix}-${++next}` });
	const firstSamples = new Map<string, number[]>();
	fixture.runtime.store.beginSourceWrite = async sourceId => ({
		write: async channels => { firstSamples.set(sourceId, channels.map(channel => channel[0]!)); },
		commit: async () => undefined, abort: async () => undefined,
	});
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([session], 'Dialogue.RPP'), { mediaFiles: [stereo] });
	assert.ok(result);
	assert.ok(validateCurrentAudioEditorProject(result.project));
	assert.equal(result.project.sources.length, 2);
	assert.ok(result.project.sources.every(source => source.kind === 'audio' && source.channelCount === 1));
	const [left, right] = result.project.clips;
	assert.ok(left?.kind === 'audio' && right?.kind === 'audio');
	assert.deepEqual(firstSamples.get(left.sourceId), [.25]);
	assert.deepEqual(firstSamples.get(right.sourceId), [-.5]);
	assert.deepEqual([left.sourceStartFrame, right.sourceStartFrame], [12000, 6000]);
	assert.equal(result.report.items.some(item => item.code === 'reaper.transformed-item-omitted'), false);
});

test('REAPER admits single-channel selections up to the PCM reader channel limit', () => {
	const supported = parseReaperDocument(reaperSession().replace('CHANMODE 0', 'CHANMODE 66'));
	assert.deepEqual(supported.media[0]?.channelIndices, [63]);
	const unsupported = parseReaperDocument(reaperSession().replace('CHANMODE 0', 'CHANMODE 131'));
	assert.equal(unsupported.media.length, 0);
	assert.ok(unsupported.issues.some(item => item.code === 'reaper.transformed-item-omitted'));
});
