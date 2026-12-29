/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { initializeAup4Database, prepareAup4PortableExport, readAup4SampleBlock } from '../src/common/editor/aup4-database.js';
import { createAup4ExportPlan } from '../src/common/editor/aup4-export.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import { createAutomationLaneFrameEvaluatorV21, normalizeAutomationLaneV21, type AutomationLaneTimebaseV21, type AutomationLanePositionV21 } from '../src/common/editor/automation-lane-v21.ts';
import type { InterpolationShape } from '../src/common/editor/interpolation-curve.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createSoundscaperProject, validateSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { SQL } from './helpers/aup4-database-harness.js';
import { audioRenderCustody } from './helpers/audio-render-custody.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const sampleRate = 48_000;
const frameCount = 4_096;
const gain = .25;
const pcm = [createFixtureSamples(frameCount, (frame) => (frame % 23 + 3) / 64),
	createFixtureSamples(frameCount, (frame) => (frame % 31 - 17) / 64)];

const flatBezier: InterpolationShape = { kind: 'bezier', control1: { position: { num: 900, den: 1 }, value: gain },
	control2: { position: { num: 1600, den: 1 }, value: gain } };

async function openLane(context: TestContext, timebase: AutomationLaneTimebaseV21, positions: readonly AutomationLanePositionV21[],
	segments: readonly InterpolationShape[]) {
	const fixture = await audioRenderCustody(context);
	const source = createAudioSource({ id: 'media', frameCount, sampleRate, channelCount: 2 });
	const clip = createAudioClip({ id: 'cut', sourceId: source.id, durationFrames: frameCount, sourceDurationFrames: frameCount, gain: .5 });
	const track = createAudioTrack({ id: 'voice', clipIds: [clip.id], gain: .75 });
	const lane = normalizeAutomationLaneV21({ id: 'constant', address: { kind: 'strip', strip: { kind: 'track', id: track.id }, parameterId: 'gain' }, timebase,
		points: positions.map((position, index) => ({ id: `point-${String(index)}`, position, value: gain })), segments });
	const original = createSoundscaperProject({ id: 'steady-gain', sampleRate, sources: [source], clips: [clip], tracks: [track], automationLanes: [lane] });
	await fixture.open(original, new Map([[source.id, pcm]]));
	const current: unknown = fixture.controller.project;
	assert.ok(validateSoundscaperProject(current));
	assert.deepEqual(current.automationLanes, [lane]);
	return { fixture, current, lane, source };
}

for (const [label, timebase, positions, segments] of [
	['a later sample point', 'absolute-samples', [2048], []],
	['a later musical point', 'musical-beats', [{ num: 1, den: 2 }], []],
	['equal held points', 'absolute-samples', [512, 2048], [{ kind: 'hold' }]],
	['equal linear points', 'absolute-samples', [512, 2048], [{ kind: 'linear' }]],
	['equal musical points', 'musical-beats', [{ num: 1, den: 32 }, { num: 1, den: 8 }], [{ kind: 'linear' }]],
	['equal eased points', 'absolute-samples', [512, 2048], [{ kind: 'eased' }]],
	['equal Bézier points and controls', 'absolute-samples', [512, 2048], [flatBezier]],
] as const) test(`native Audacity export preserves constant gain from ${label}`, async context => {
	const { fixture, current, lane, source } = await openLane(context, timebase, positions, segments);
	const evaluate = createAutomationLaneFrameEvaluatorV21(lane, { sampleRate, tempoMap: current.tempoMap });
	const rendered = await fixture.render(frameCount);
	for (let frame = 0; frame < frameCount; frame++) assert.equal(evaluate(frame), gain);
	for (const [channel, received] of rendered.entries()) {
		const physical = pcm[channel]!;
		assert.equal(received.findIndex((value, frame) => !Object.is(value, physical[frame]! * .5 * gain)), -1);
	}
	for (const generation of ['aup3', 'aup4'] as const) {
		const database = new SQL.Database();
		try {
			const initialize = generation === 'aup3' ? initializeAup3Database : initializeAup4Database;
			const verify = generation === 'aup3' ? prepareAup3PortableExport : prepareAup4PortableExport;
			initialize(database);
			const entry = { projectId: 'portable', database, pool: null, targetGeneration: generation };
			const { begin, appendSource, finalize } = createAup4SnapshotWrites({ requireWritableProject: () => entry });
			const operation = { id: 'save', checkCancelled() {}, progress() {} };
			const { snapshotId } = begin({ projectId: entry.projectId, project: current, autosave: false }, operation);
			appendSource({ projectId: entry.projectId, snapshotId, source: { sourceId: source.id, channels: pcm } }, operation);
			const { compatibilityReport } = finalize({ projectId: entry.projectId, snapshotId }, operation);
			const portable = new SQL.Database(database.export());
			try {
				const { document } = verify(portable);
				assert.ok(document);
				const reopened = await decodeAudacityProjectTree(document.root, (id: number) => readAup4SampleBlock(portable, id), { sourceGeneration: generation });
				assert.equal(reopened.project.tracks[0]?.gain, gain);
				assert.deepEqual(reopened.sources[0]?.channels, pcm);
				assert.ok(!compatibilityReport.items.some((item: { code: string }) => item.code === 'AUTOMATION_LANES_OMITTED'));
			} finally { portable.close(); }
		} finally { database.close(); }
	}
});

for (const control of ['control1', 'control2'] as const) test(`equal automation endpoints keep a Bézier curve with a different ${control} gain`, async context => {
	const bowed = { ...flatBezier, [control]: { ...flatBezier[control], value: .75 } };
	const { fixture, current, lane } = await openLane(context, 'absolute-samples', [512, 2048], [bowed]);
	const evaluate = createAutomationLaneFrameEvaluatorV21(lane, { sampleRate, tempoMap: current.tempoMap });
	assert.equal(evaluate(0), gain);
	assert.ok(evaluate(1024) > gain);
	const [left] = await fixture.render(frameCount);
	assert.ok(left && left[1024]! > pcm[0]![1024]! * .5 * gain);
	for (const generation of ['aup3', 'aup4'] as const) {
		const plan = createAup4ExportPlan(current, { targetGeneration: generation });
		assert.equal(plan.project.tracks[0]?.gain, .75);
		assert.ok(plan.compatibilityReport.items.some((item: { code: string }) => item.code === 'AUTOMATION_LANES_OMITTED'));
	}
});
