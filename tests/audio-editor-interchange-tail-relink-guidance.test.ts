/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { isUnboundInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const rate = 48_000;
const left = createFixtureSamples(rate, (frame) => (frame % 23 - 7) / 64);
const right = createFixtureSamples(rate, (frame) => (frame % 11 + 3) / 64);
const recording = (length: number) => new File([Uint8Array.from(encodeWav([left.subarray(0, length), right.subarray(0, length)],
	{ sampleRate: rate, float: true }))], 'Dialogue.wav', { type: 'audio/wav' });
const fcpxml = `<fcpxml version="1.10"><resources><format id="format" frameDuration="1/24s"/>
	<asset id="dialogue" hasAudio="1" audioSources="1" audioChannels="2" audioRate="48000" duration="1s">
	<media-rep kind="original-media" src="file:///Audio/Dialogue.wav"/></asset></resources>
	<library><event><project name="FCPXML dialogue"><sequence format="format" audioRate="48k" audioLayout="stereo"><spine>
	<clip name="Dialog" duration="1s"><audio ref="dialogue" srcID="1" srcCh="2,1" start="1/4s" duration="1/2s"/></clip>
	</spine></sequence></project></event></library></fcpxml>`;
const edl = 'TITLE: Interview\n* FPS: 25\n001 AX A2 C 00:00:00:05 00:00:00:15 00:00:00:00 00:00:00:10\n* FROM CLIP: Dialogue.wav\n';

for (const [format, input, splitFrame, expected] of [['fcpxml', fcpxml, 24_000, [right, left]], ['edl', edl, 19_200, [right]]] as const) {
	test(`${format} decoded selector tail directs users to the exact Clip Relink action`, async context => {
		const { controller, store } = await controllerSession(context);
		const result: unknown = await controller.actions.project.openInterchange(new File([input], `Dialogue.${format}`), { mediaFiles: [recording(splitFrame)] });
		assert.ok(result && typeof result === 'object' && 'report' in result && result.report && typeof result.report === 'object');
		const rows: unknown = Reflect.get(result.report, 'items');
		assert.ok(Array.isArray(rows));
		const warning: unknown = rows.find(row => row?.code === `${format}.clip-tail-retained-offline`);
		assert.ok(warning && typeof warning === 'object' && 'message' in warning && typeof warning.message === 'string');
		assert.match(warning.message, /Use Relink in the clip menu to select a complete copy/u);
		const before: unknown = controller.project;
		assert.ok(validateSoundscaperProject(before));
		const [prefix, tail] = before.clips;
		assert.ok(prefix?.kind === 'audio' && tail?.kind === 'audio');
		assert.equal(tail.sourceStartFrame, splitFrame);
		assert.ok(isUnboundInterchangeAudioSource(before.sources.find(source => source.id === tail.sourceId)));
		const stage = await controller.actions.projectBin.prepareReplacement(tail.id, recording(rate), 'unbound-timeline-audio');
		assert.ok(stage && controller.actions.projectBin.applyReplacement(stage.token) === tail.id);
		const rebound: unknown = controller.project;
		assert.ok(validateSoundscaperProject(rebound));
		assert.deepEqual(rebound.clips[0], prefix);
		const newTail = rebound.clips[1];
		assert.ok(newTail?.kind === 'audio' && newTail.sourceStartFrame === splitFrame);
		const source = rebound.sources.find(candidate => candidate.id === newTail.sourceId);
		assert.ok(source?.kind === 'audio');
		const pcm = await readCustodyPcm(store, source);
		assert.equal(pcm.length, expected.length);
		for (const [index, plane] of pcm.entries()) assert.equal(plane.findIndex((value, frame) => !Object.is(value, expected[index]![frame])), -1);
	});
}
