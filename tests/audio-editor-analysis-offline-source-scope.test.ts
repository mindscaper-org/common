/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createEffect } from '../src/common/editor/effects.js';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';

const RATE = 48_000;
const HALF_SECOND = RATE / 2;

async function openAnalysisProject(context: TestContext, {
	missing, withDetector = false, laterOnProgramme = false,
}: Readonly<{ missing: readonly string[]; withDetector?: boolean; laterOnProgramme?: boolean }>) {
	const native = createNodeWebAudioEngineFactory(context);
	const { controller, store } = await controllerSession(context, {
		engine: native.createEngine(), engineFactory: native.createEngine,
	});
	const stretchedOther = missing.includes('other');
	const inputs = [{ id: 'programme', frequency: 1_000 }, { id: 'other', frequency: 700 },
		...(withDetector ? [{ id: 'detector', frequency: 400 }] : [])];
	const sources = inputs.map(({ id }) => ({ id, name: id, storageKey: id,
		sampleRate: RATE, channelCount: 1, frameCount: RATE }));
	const base = createSoundscaperProject({ id: 'analysis-offline', sampleRate: RATE, sources,
		clips: inputs.map(({ id }) => ({ id: `${id}-clip`, sourceId: id,
			timelineStartFrame: id === 'detector' ? 0 : id === 'other' && laterOnProgramme ? RATE * 2 : HALF_SECOND,
			durationFrames: id === 'detector' ? HALF_SECOND : RATE,
			sourceDurationFrames: id === 'detector' || (id === 'other' && stretchedOther) ? HALF_SECOND : RATE,
			...(id === 'other' && stretchedOther ? { speedRatio: .5 } : {}),
		})),
		tracks: inputs.filter(({ id }) => id !== 'other' || !laterOnProgramme).map(({ id }) => ({
			id, name: id, clipIds: id === 'programme' && laterOnProgramme ? ['programme-clip', 'other-clip'] : [`${id}-clip`],
			...(withDetector && id === 'programme' ? { effectsActive: true, effects: [createEffect('gate', {
				id: 'gate', params: { threshold: -35, attack: 0, hold: 1, release: .01, rangeDb: -80 },
			})] } : {}),
		})),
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
		const pcm = Float32Array.from({ length: RATE }, (_, frame) => amplitude * Math.sin(2 * Math.PI * input.frequency * frame / RATE));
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
	assertProgrammeSpectrum(await controller.actions.analysis.plotSpectrum('track'));
	const { frequency } = spectrumPeak(await controller.actions.analysis.plotSpectrum('master'));
	assert.ok(Math.abs(frequency - 700) < 25);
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
