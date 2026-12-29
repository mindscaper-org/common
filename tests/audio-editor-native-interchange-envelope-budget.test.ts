/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { SCAPE_PROJECT_BINARY_HARD_LIMITS, parseScapeProjectDocument, serializeScapeProjectDocument } from '../src/common/editor/scape-project-document.ts';
import { countAudioEditorProjectValidationStructure } from '../src/common/editor/project-validation-budget.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { loadSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { ardourSession } from './helpers/native-daw-import-fixtures.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const warningCode = 'ardour.envelope-capacity-omitted';

function sessionWithEnvelopes(eventCounts: readonly number[]) {
	const regions = eventCounts.map((count, index) => {
		const events = createFixtureArray(count, (frame) => `${frame * 4} ${frame % 2 ? '.25' : '.75'}`).join('\n');
		return `<Region id="${40 + index}" name="Region ${index + 1}" type="audio" source-0="10" channels="1" position="${index * 80_000}" start="12000" length="80000" scale-amplitude=".75">
			<Envelope><AutomationList interpolation-style="Discrete"><events>${events}</events></AutomationList></Envelope>
		</Region>`;
	});
	return ardourSession().replace(/<Region id="40"[\s\S]*?\/>/u, regions.join('\n'));
}

async function openWithEnvelopes(context: TestContext, eventCounts: readonly number[]) {
	const native = createNodeWebAudioEngineFactory(context);
	const { controller } = await controllerSession(context, { engine: native.createEngine(), engineFactory: native.createEngine });
	const media = new File([Uint8Array.from(encodeWav([new Float32Array(100_000).fill(.125)], { sampleRate: 48_000, float: true }))], 'voice.wav');
	const result = await controller.actions.project.openInterchange(new File([sessionWithEnvelopes(eventCounts)], 'Native.ardour'), { mediaFiles: [media] });
	assert.ok(result);
	const project = clipboardProject(controller.project);
	assert.ok(countAudioEditorProjectValidationStructure(project, SCAPE_PROJECT_BINARY_HARD_LIMITS) <= SCAPE_PROJECT_BINARY_HARD_LIMITS.maximumTraversalNodes);
	assert.equal(project.sources.length, 1);
	assert.equal(project.tracks.length, 1);
	assert.deepEqual(project.clips.map(clip => clip.kind === 'audio' && [clip.timelineStartFrame, clip.durationFrames, clip.gain]),
		eventCounts.map((_, index) => [index * 80_000, 80_000, .75]));
	return { project, warnings: result.report.items.filter(item => item.code === warningCode) };
}

test('an almost-full envelope leaves its Ardour cut and a later fitting curve editable', async context => {
	const { project, warnings } = await openWithEnvelopes(context, [16_666, 20]);
	assert.deepEqual(project.clips.map(clip => clip.kind === 'audio' && clip.envelope.length), [0, 40]);
	assert.deepEqual(warnings.map(warning => [warning.scope.id, warning.data.projectedPoints]), [[project.clips[0]?.id, 33_332]]);
});

test('aggregate envelope admission keeps separate fitting Ardour curves and reports the omitted one', async context => {
	const { project, warnings } = await openWithEnvelopes(context, [10_000, 9_000, 6_000]);
	assert.deepEqual(project.clips.map(clip => clip.kind === 'audio' && clip.envelope.length), [20_000, 0, 12_000]);
	assert.deepEqual(warnings.map(warning => [warning.scope.id, warning.data.projectedPoints]), [[project.clips[1]?.id, 18_000]]);
	const reloaded = loadSoundscaperProject(parseScapeProjectDocument(serializeScapeProjectDocument(project)));
	assert.deepEqual(clipboardProject(reloaded.project).clips, project.clips);
});

test('every Ardour curve remains editable when their combined points fit the complete project', async context => {
	const { project, warnings } = await openWithEnvelopes(context, [10_000, 6_000]);
	assert.deepEqual(project.clips.map(clip => clip.kind === 'audio' && clip.envelope.length), [20_000, 12_000]);
	assert.deepEqual(warnings, []);
});
