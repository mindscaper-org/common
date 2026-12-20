/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createAafExport } from '../src/common/editor/aaf-export.ts';
import { parseAafDocument } from '../src/common/editor/aaf-import.ts';
import { evaluateClipFadeAt } from '../src/common/editor/audio-clip-transition-gain.ts';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { createReferenceAaf, withAafReference } from './helpers/aaf-reference.ts';
import { storedChannel } from './helpers/audio-editor-multitrack-selection-harness.js';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

function fadedSourceClip(inType: 'FadeLinearAmp' | 'FadeLinearPower') {
	return withAafReference(`
path = sys.argv[1]
with aaf2.open(path, 'rw', extensions=False) as f:
    slot = next(f.content.compositionmobs()).slots[0]
    clip = slot.segment.components[1]
    clip['FadeInLength'].value = 4800
    clip['FadeInType'].value = '${inType}'
    clip['FadeOutLength'].value = 7200
    clip['FadeOutType'].value = 'FadeLinearAmp'
with aaf2.open(path, 'r', extensions=False) as f:
    slot = next(f.content.compositionmobs()).slots[0]
    clip = slot.segment.components[1]
    print(json.dumps([int(slot.edit_rate), clip['FadeInLength'].value, clip['FadeInType'].value,
        clip['FadeOutLength'].value, clip['FadeOutType'].value]))
`, (path, stdout) => {
		assert.deepEqual(JSON.parse(stdout), [48000, 4800, inType, 7200, 'FadeLinearAmp']);
		return Uint8Array.from(readFileSync(path));
	}, createReferenceAaf());
}

test('AAF File Open keeps linear SourceClip fades on the composition edit clock', async () => {
	const fixture = createFixture();
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([
		fadedSourceClip('FadeLinearAmp'),
	], 'Voice fades.aaf'));
	assert.ok(result);
	assert.ok(validateCurrentAudioEditorProject(result.project));
	const clip = result.project.clips[0]!;
	assert.ok(clip.kind === 'audio');
	assert.deepEqual([clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame], [24000, 24000, 11025]);
	assert.deepEqual([clip.fadeInFrames, clip.fadeOutFrames], [4800, 7200]);
	assert.ok(typeof clip.durationFrames === 'number');
	assert.equal(evaluateClipFadeAt(2400, clip.durationFrames, clip.fadeInFrames, 'in', clip.fadeInShape), 0.5);
	assert.equal(result.report.items.some(item => item.code === 'aaf.fades-omitted'), false);
});

test('AAF reports an unsupported fade shape while retaining the other linear edge', () => {
	const document = parseAafDocument(fadedSourceClip('FadeLinearPower'));
	const clip = document.tracks[0]?.clips[0];
	assert.deepEqual(clip?.fadeOut, { num: 3, den: 20 });
	assert.equal(clip?.fadeIn, undefined);
	assert.ok(document.issues.some(item => item.code === 'aaf.fades-omitted'));
});

for (const nonlinear of [false, true]) test(`AAF export preserves ${nonlinear ? 'the supported linear edge' : 'both linear edges'} and its native source`, async context => {
	const { controller, store } = await controllerSession(context);
	const opened = await controller.actions.project.openInterchange(new File([fadedSourceClip('FadeLinearAmp')], 'Voice fades.aaf'));
	assert.ok(opened);
	const clip = opened.project.clips[0];
	assert.ok(clip?.kind === 'audio');
	assert.deepEqual(await storedChannel(store, clip.sourceId, 0), new Float32Array(44100).fill(.25));
	if (nonlinear) controller.actions.clip.update(clip.id, { fadeInShape: 2, gain: .5 });
	const written = await controller.actions.export.exportAaf();
	assert.ok(written);
	const wire = withAafReference(`
with aaf2.open(sys.argv[1], 'r', extensions=False) as f:
    slot = next(f.content.compositionmobs()).slots[0]
    gap, clip = list(slot.segment.components)
    clip.validate()
    def fade(edge):
        length = clip['Fade' + edge + 'Length'].value
        return [length, clip['Fade' + edge + 'Type'].value] if length else None
    print(json.dumps([int(slot.edit_rate), gap.length, clip.length, int(clip.slot.edit_rate), clip.start,
        fade('In'), fade('Out')]))
`, (_path, stdout): unknown => JSON.parse(stdout), written.bytes);
	assert.deepEqual(wire, [48000, 24000, 24000, 44100, 11025,
		nonlinear ? null : [4800, 'FadeLinearAmp'], [7200, 'FadeLinearAmp']]);
	assert.equal(written.report.items.some(item => item.code === 'aaf.clip-processing-omitted'), nonlinear);
	assert.equal(written.report.items.some(item => item.code === 'aaf.clip-fades-omitted'), nonlinear);
	const reopened = await controller.actions.project.openInterchange(new File([Uint8Array.from(written.bytes)], written.fileName));
	assert.ok(reopened);
	const restored = clipboardProject(reopened.project).clips[0];
	assert.ok(restored?.kind === 'audio');
	assert.deepEqual([restored.timelineStartFrame, restored.durationFrames, restored.sourceStartFrame], [24000, 24000, 11025]);
	assert.deepEqual([restored.fadeInFrames, restored.fadeOutFrames], [nonlinear ? 0 : 4800, 7200]);
	assert.ok(typeof restored.durationFrames === 'number' && typeof restored.fadeOutFrames === 'number');
	assert.equal(evaluateClipFadeAt(20400, restored.durationFrames, restored.fadeOutFrames, 'out', restored.fadeOutShape), .5);
	const pcm = await storedChannel(store, restored.sourceId, 0);
	assert.equal(pcm.length, 44100);
	assert.ok(pcm.every(sample => Math.abs(sample - .25) <= 1 / 8_388_608), 'AAF retains the full source within its 24-bit dither');
});

test('AAF preserves the cut but reports fades on overlapping clips separately', () => {
	const source = { id: 'voice', name: 'Voice.wav', sampleRate: 48_000, frameCount: 48_000, channelCount: 1 };
	const first = { id: 'first', kind: 'audio', sourceId: source.id, timelineStartFrame: 0, durationFrames: 24000, fadeOutFrames: 4800 };
	const second = { ...first, id: 'second', timelineStartFrame: 18000, fadeInFrames: 4800, fadeOutFrames: 0 };
	const result = createAafExport({ project: { sampleRate: 48_000, sources: [source], clips: [first, second],
		tracks: [{ id: 'track', type: 'audio', clipIds: [first.id, second.id] }] } });
	const restored = parseAafDocument(result.bytes).tracks.flatMap(track => track.clips);
	assert.deepEqual(restored.map(clip => [clip.start, clip.duration, clip.fadeIn, clip.fadeOut]), [
		[{ num: 0, den: 1 }, { num: 1, den: 2 }, undefined, undefined],
		[{ num: 3, den: 8 }, { num: 1, den: 2 }, undefined, undefined],
	]);
	assert.deepEqual(result.report.items.filter(item => item.code === 'aaf.clip-fades-omitted').map(item => item.scope.id), [first.id, second.id]);
});
