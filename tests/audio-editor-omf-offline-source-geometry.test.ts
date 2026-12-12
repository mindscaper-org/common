/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createOmfExport } from '../src/common/editor/omf-export.ts';
import { parseOmfDocument } from '../src/common/editor/omf-import.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { buildTimelineInterchangeProject } from '../src/common/editor/timeline-interchange-project.ts';

test('a linked OMF with no companion retains its mono native WAV source clock', () => {
	const exportResult = createOmfExport({ project: {
		title: 'Linked dialogue', sampleRate: 48000,
		sources: [{ id: 'voice', kind: 'audio', name: 'Voice.wav', frameCount: 44100, sampleRate: 44100, channelCount: 1 }],
		clips: [{ id: 'cut', kind: 'audio', sourceId: 'voice', timelineStartFrame: 4800, sourceStartFrame: 4410, durationFrames: 9600 }],
		tracks: [{ id: 'dialogue', type: 'audio', name: 'Dialogue', clipIds: ['cut'] }],
	} });
	const document = parseOmfDocument(exportResult.bytes);
	let next = 0;
	const plan = buildTimelineInterchangeProject(document, { createStableId: prefix => `${prefix}-${++next}` });
	const project = createCurrentAudioEditorProject(plan.project);
	const source = project.sources[0]!;
	assert.ok(source.kind === 'audio');
	assert.equal(project.sampleRate, 48000);
	assert.deepEqual([source.sampleRate, source.frameCount, source.channelCount], [44100, 44100, 1]);
	const clip = project.clips[0]!;
	assert.ok(clip.kind === 'audio');
	assert.deepEqual([clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames],
		[4800, 9600, 4410, 8820]);
	assert.ok(plan.report.items.some(item => item.code === 'omf.media-missing'));
});
