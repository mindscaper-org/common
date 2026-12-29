/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createEffect } from '../src/common/editor/effects.js';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const RATE = 48_000;
const HALF_SECOND = RATE / 2;

async function openAnalysisProject(context: TestContext, {
	missing, withDetector = false, laterOnProgramme = false, stretchOther = missing.includes('other'), withLookahead = false,
}: Readonly<{ missing: readonly string[]; withDetector?: boolean; laterOnProgramme?: boolean; stretchOther?: boolean; withLookahead?: boolean }>) {
	const native = createNodeWebAudioEngineFactory(context);
	const { controller, store } = await controllerSession(context, {
		engine: native.createEngine(), engineFactory: native.createEngine,
	});
	const inputs = [{ id: 'programme', frequency: 1_000 }, { id: 'other', frequency: 700 },
		...(withDetector ? [{ id: 'detector', frequency: 400 }] : [])];
	const sources = inputs.map(({ id }) => ({ id, name: id, storageKey: id,
		sampleRate: RATE, channelCount: 1, frameCount: RATE }));
	const base = createSoundscaperProject({ id: 'analysis-offline', sampleRate: RATE, sources,
		clips: inputs.map(({ id }) => ({ id: `${id}-clip`, sourceId: id,
			timelineStartFrame: id === 'detector' ? 0 : id === 'other' && laterOnProgramme ? RATE : HALF_SECOND,
			durationFrames: id === 'detector' ? HALF_SECOND : RATE,
			sourceDurationFrames: id === 'detector' || (id === 'other' && stretchOther) ? HALF_SECOND : RATE,
			...(id === 'other' && stretchOther ? { speedRatio: .5 } : {}),
			...(id === 'other' && withLookahead ? { effectsActive: true, effects: [createEffect('delay', { params: { time: .4, feedback: .5, mix: .75 } })] } : {}),
		})),
		tracks: inputs.filter(({ id }) => id !== 'other' || !laterOnProgramme).map(({ id }) => ({
			id, name: id, clipIds: id === 'programme' && laterOnProgramme ? ['programme-clip', 'other-clip'] : [`${id}-clip`],
			...(id === 'programme' ? { color: 'orange' } : {}),
			...(withDetector && id === 'programme' ? { effectsActive: true, effects: [createEffect('gate', {
				id: 'gate', params: { threshold: -35, attack: 0, hold: 1, release: .01, rangeDb: -80 },
			})] } : {}),
		})),
		...(withLookahead ? { master: { effectsActive: true, effects: [createEffect('limiter', { params: { ceiling: -24, lookahead: .05, release: .1 } })] } } : {}),
	});
	const project = withDetector ? createSoundscaperProject({ ...base,
		mixer: { ...base.mixer, edges: [...base.mixer.edges, { id: 'key', kind: 'sidechain',
			source: { kind: 'track', id: 'detector' },
			destination: { kind: 'effect-sidechain', strip: { kind: 'track', id: 'programme' }, effectId: 'gate' },
			position: 'pre-fader', enabled: true, level: 1, channelMap: [0],
		}] },
	}) : base;
	for (const source of project.sources) {
		if (missing.includes(source.id)) continue;
		assert.equal(source.kind, 'audio');
		const input = inputs.find(({ id }) => id === source.id);
		assert.ok(input);
		const amplitude = source.id === 'other' ? .7 : .25;
		const pcm = createFixtureSamples(RATE, (frame) => amplitude * Math.sin(2 * Math.PI * input.frequency * frame / RATE));
		const writer = await store.beginSourceWrite(source.storageKey, source);
		for (let offset = 0; offset < pcm.length; offset += source.chunkFrames) {
			await writer.write([pcm.slice(offset, offset + source.chunkFrames)]);
		}
		await writer.commit();
	}
	await store.saveProject(project);
	await controller.actions.project.open(project);
	assert.deepEqual([...controller.getSnapshot().missingSourceIds].sort(), [...missing].sort());
	await controller.actions.timeline.selectTrack('programme');
	controller.actions.timeline.setExactSelection(HALF_SECOND, RATE, { trackIds: ['programme'] });
	return controller;
}

function spectrumPeak(report: unknown) {
	assert.ok(report && typeof report === 'object' && 'peak' in report && report.peak && typeof report.peak === 'object');
	assert.ok('frequency' in report.peak && typeof report.peak.frequency === 'number');
	assert.ok('db' in report.peak && typeof report.peak.db === 'number');
	assert.ok('startFrame' in report && report.startFrame === HALF_SECOND);
	assert.ok('endFrame' in report && report.endFrame === RATE);
	return { frequency: report.peak.frequency, db: report.peak.db };
}

function assertProgrammeSpectrum(report: unknown) {
	const { frequency, db } = spectrumPeak(report);
	assert.ok(Math.abs(frequency - 1_000) < 25);
	assert.ok(db > -30);
}

test('selected-track spectrum measures programme PCM even when another track has a louder tone', async context => {
	const controller = await openAnalysisProject(context, { missing: [] });
	const selected = await controller.actions.analysis.plotSpectrum('track');
	assertProgrammeSpectrum(selected);
	assert.ok(selected && typeof selected === 'object' && 'trackId' in selected && 'name' in selected && 'color' in selected);
	assert.deepEqual([selected.trackId, selected.name, selected.color], ['programme', 'programme', 'orange']);
	const { frequency } = spectrumPeak(await controller.actions.analysis.plotSpectrum('master'));
	assert.ok(Math.abs(frequency - 700) < 25);
});

test('master spectrum preserves lookahead at the exclusive boundary even when later effect media is unavailable', async context => {
	let expected: unknown;
	await context.test('all media available', async child => {
		const online = await openAnalysisProject(child, { missing: [], laterOnProgramme: true, withLookahead: true });
		expected = await online.actions.analysis.plotSpectrum('master');
		const { frequency, db } = spectrumPeak(expected);
		assert.ok(Math.abs(frequency - 1_000) < 25);
		assert.ok(db < -23, 'the master limiter must participate in the scoped render');
	});
	await context.test('later source missing', async child => {
		const missing = await openAnalysisProject(child, {
			missing: ['other'], laterOnProgramme: true, stretchOther: false, withLookahead: true,
		});
		const report = await missing.actions.analysis.plotSpectrum('master');
		assert.ok(report, 'a clip at the exclusive end does not enter the delayed graph');
		assert.deepEqual(report, expected);
		missing.actions.timeline.setExactSelection(HALF_SECOND, RATE + 1, { trackIds: [] });
		assert.equal(await missing.actions.analysis.plotSpectrum('master'), null);
		assert.match(JSON.stringify(missing.getSnapshot().status), /localSourcesMissing/u);
	});
});

test('master spectrum skips preparation for an unavailable stretch clip at the exclusive boundary', async context => {
	const controller = await openAnalysisProject(context, { missing: ['other'], laterOnProgramme: true });
	controller.actions.timeline.setExactSelection(HALF_SECOND, RATE, { trackIds: [] });
	const report = await controller.actions.analysis.plotSpectrum();
	assertProgrammeSpectrum(report);
	assert.partialDeepStrictEqual(report, { scope: 'master' });
	controller.actions.timeline.setExactSelection(0, 0, { trackIds: [] });
	assert.equal(await controller.actions.analysis.plotSpectrum('master'), null);
	assert.match(JSON.stringify(controller.getSnapshot().status), /localSourcesMissing/u);
});

test('selected-track spectrum ignores unrelated missing PCM, while the full mix still requires it', async context => {
	const controller = await openAnalysisProject(context, { missing: ['other'] });
	const before = structuredClone(controller.project);
	assertProgrammeSpectrum(await controller.actions.analysis.plotSpectrum());
	assert.deepEqual(controller.getSnapshot().lastAnalysisRequest, { type: 'spectrum', scope: 'track', options: {} });
	assertProgrammeSpectrum(await controller.actions.analysis.repeatLast());
	assert.equal(await controller.actions.analysis.plotSpectrum('master'), null);
	assert.match(JSON.stringify(controller.getSnapshot().status), /localSourcesMissing/u);
	assert.deepEqual(controller.project, before);
});

test('offline media after the selected track range does not enter its spectrum', async context => {
	const controller = await openAnalysisProject(context, { missing: ['other'], laterOnProgramme: true });
	assertProgrammeSpectrum(await controller.actions.analysis.plotSpectrum('track'));
});

test('a detector clip before the selected range still contributes during pre-roll', async context => {
	const controller = await openAnalysisProject(context, { missing: ['other'], withDetector: true });
	assertProgrammeSpectrum(await controller.actions.analysis.plotSpectrum('track'));
});

test('selected-track spectrum still requires missing selected PCM and pre-roll detector PCM', async context => {
	for (const missing of ['programme', 'detector']) {
		await context.test(missing, async child => {
			const controller = await openAnalysisProject(child, { missing: [missing], withDetector: true });
			assert.equal(await controller.actions.analysis.plotSpectrum('track'), null);
			assert.match(JSON.stringify(controller.getSnapshot().status), /localSourcesMissing/u);
		});
	}
});
