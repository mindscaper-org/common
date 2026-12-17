/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
	audacityXmlAttribute, audacityXmlChildren, decodeAudacityBinaryXml, encodeAudacityBinaryXml,
} from '../src/common/editor/audacity-binary-xml.js';
import { decodeAup4ProjectTree } from '../src/common/editor/aup4-conversion.js';
import { createAup4ExportPlan } from '../src/common/editor/aup4-export.js';
import { createAup4ProjectTree, createAup4SampleBlock } from '../src/common/editor/aup4-profile.js';
import { evaluateClipFadeAt } from '../src/common/editor/audio-clip-transition-gain.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { createAudioClip, createAudioSource, createAudioTrack, createLabelTrack } from '../src/common/editor/project-media-factory.ts';
import { timelineMarkerGroupId } from '../src/common/editor/timeline-marker-groups.ts';

const sampleRate = 48_000;
const frames = 480;
const references = (sourceId: string) => new Map([[sourceId + ':0', [{ blockId: 1, start: 0, sampleCount: frames }]]]);
const children = audacityXmlChildren;
const waveClip = (root: ReturnType<typeof createAup4ProjectTree>) => children(children(root, 'wavetrack')[0], 'waveclip')[0];
const label = (root: ReturnType<typeof createAup4ProjectTree>) => children(children(root, 'labeltrack')[0], 'label')[0];

async function importedProject() {
	const source = createAudioSource({ id: 'source', storageKey: 'source', frameCount: frames, channelCount: 1, sampleRate });
	const clip = createAudioClip({ id: 'clip', sourceId: source.id, durationFrames: frames, sourceDurationFrames: frames, groupId: 'original' });
	const track = createAudioTrack({ id: 'track', clipIds: [clip.id] });
	const labels = createLabelTrack({ id: 'labels', labels: [{ id: 'note', title: 'Note', startFrame: 0, endFrame: 240 }] });
	const project = createCurrentAudioEditorProject({ id: 'project', sampleRate, sources: [source], clips: [clip], tracks: [track, labels] });
	const tree = createAup4ProjectTree(project, references(source.id));
	const nativeClip = waveClip(tree);
	nativeClip.content.push(
		{ kind: 'attribute', name: 'fadeIn', value: 0.005, type: 'double', digits: 8 },
		{ kind: 'attribute', name: 'fadeOut', value: 0.0025, type: 'double', digits: 8 },
		{ kind: 'attribute', name: 'fadeInType', value: 2, type: 'int' },
		{ kind: 'attribute', name: 'fadeOutType', value: 3, type: 'int' },
	);
	label(tree).content.push({ kind: 'attribute', name: 'groupId', value: 0, type: 'long' });
	const { dictionary, document } = encodeAudacityBinaryXml(tree);
	let nextId = 0;
	return (await decodeAup4ProjectTree(decodeAudacityBinaryXml(dictionary, document).root,
		async () => createAup4SampleBlock(new Float32Array(frames).fill(0.5)), {
			idFactory: (prefix: string) => prefix + '-' + String(++nextId),
		})).project;
}

test('Audacity 4.1 fades import with their exact editable lengths and curves', async () => {
	const project = await importedProject();
	const clip = project.clips[0];
	assert.equal(clip.fadeInFrames, 240);
	assert.equal(clip.fadeOutFrames, 120);
	assert.equal(clip.fadeInShape, 'audacity-exponential');
	assert.equal(clip.fadeOutShape, 'square-root');
	assert.ok(Math.abs(evaluateClipFadeAt(120, frames, 240, 'in', clip.fadeInShape) - 1 / 11) < 1e-12);
	assert.ok(Math.abs(evaluateClipFadeAt(420, frames, 120, 'out', clip.fadeOutShape) - Math.SQRT1_2) < 1e-12);

	const native = createAup4ExportPlan(project, { editableFades: true });
	const editable = waveClip(createAup4ProjectTree(native.project, references(native.project.sources[0].id)));
	assert.equal(audacityXmlAttribute(editable, 'fadeIn'), 0.005);
	assert.equal(audacityXmlAttribute(editable, 'fadeOutType'), 3);
	assert.equal(children(children(editable, 'envelope')[0], 'controlpoint').length, 0);

	const legacy = createAup4ExportPlan(project);
	const compatible = waveClip(createAup4ProjectTree(legacy.project, references(legacy.project.sources[0].id)));
	assert.equal(audacityXmlAttribute(compatible, 'fadeIn'), undefined);
	assert.equal(audacityXmlAttribute(compatible, 'fadeOutType'), undefined);
	assert.ok(children(children(compatible, 'envelope')[0], 'controlpoint').length > 2);
});

test('a label and clip share the same group after import and export', async () => {
	const project = await importedProject();
	assert.equal(timelineMarkerGroupId(project.timelineAnnotations[0]), project.clips[0].groupId);
	const plan = createAup4ExportPlan(project);
	const tree = createAup4ProjectTree(plan.project, references(plan.project.sources[0].id));
	assert.equal(audacityXmlAttribute(label(tree), 'groupId'), 0);
	assert.equal(audacityXmlAttribute(waveClip(tree), 'groupId'), 0);
});
