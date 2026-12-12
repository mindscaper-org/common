/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseAafDocument } from '../src/common/editor/aaf-import.ts';
import { evaluateClipFadeAt } from '../src/common/editor/audio-clip-transition-gain.ts';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { createReferenceAaf, withAafReference } from './helpers/aaf-reference.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';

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
