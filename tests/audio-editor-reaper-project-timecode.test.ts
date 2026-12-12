/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { parseReaperDocument } from '../src/common/editor/reaper-import.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { reaperSession } from './helpers/reaper-import-fixture.ts';

for (const [mode, origin, rate, dropFrame, timecode] of [
	['0 2 0 25 0 -1 0 0', '3600', { num: 25, den: 1 }, false, { negative: false, hours: 1, minutes: 0, seconds: 0, frames: 0 }],
	['5 3 0 30 1 -1 0 0', '-60.06', { num: 30000, den: 1001 }, true, { negative: true, hours: 0, minutes: 1, seconds: 0, frames: 2 }],
] as const) test(`REAPER File Open keeps the authored ${rate.num}/${rate.den} sequence timecode clock`, async () => {
	const text = reaperSession().replace('  TEMPO ', `  TIMEMODE ${mode}\n  PROJOFFS ${origin} 0 0\n  TEMPO `);
	let next = 0;
	const fixture = createFixture({ createStableId: prefix => `${prefix}-${++next}` });
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([text], 'Dialogue.RPP'));
	assert.ok(result);
	assert.ok(validateCurrentAudioEditorProject(result.project));
	const sequence = result.project.sequences[0]!;
	assert.deepEqual(sequence.rate, rate);
	assert.equal(sequence.dropFrame, dropFrame);
	assert.deepEqual(sequence.startTimecode, timecode);
	assert.equal(result.project.clips[0]?.timelineStartFrame, 24000);
	assert.equal(result.report.items.some(item => item.code === 'reaper.sequence-clock-converted'), false);
});

test('REAPER reports a rounded project origin and retains the legacy clock fallback', () => {
	const format = (mode: string) => reaperSession().replace('  TEMPO ', `  TIMEMODE ${mode}\n  PROJOFFS 0.02 0 0\n  TEMPO `);
	const rounded = parseReaperDocument(format('0 2 0 25 0 -1 0 0'));
	assert.equal(rounded.startFrameCount, 1);
	assert.ok(rounded.issues.some(item => item.code === 'reaper.timecode-converted'));
	const legacy = parseReaperDocument(format('1 0 -1'));
	assert.deepEqual(legacy.rate, { num: 30, den: 1 });
	assert.equal(legacy.startFrameCount, 0);
	assert.ok(legacy.issues.some(item => item.code === 'reaper.sequence-clock-converted'));
});
