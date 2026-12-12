/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import { interchangePythonExecutable } from '../scripts/lib/interchange-python.mjs';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';

function referenceTimeline(): string {
	const referenceRoot = resolve(import.meta.dirname, '../vendor/interchange-conformance');
	return execFileSync(interchangePythonExecutable({ referenceRoot }), ['-c', `
import opentimelineio as otio
rt, tr = otio.opentime.RationalTime, otio.opentime.TimeRange
edit = otio.schema.Timeline(name='Review', global_start_time=rt(90000, 25))
track = otio.schema.Track(kind=otio.schema.TrackKind.Video)
reference = otio.schema.ExternalReference(target_url='file:///review/Camera.mov', available_range=tr(rt(0,25), rt(250,25)))
track.append(otio.schema.Clip(name='Shot', media_reference=reference, source_range=tr(rt(0,25), rt(250,25))))
edit.tracks.append(track)
edit.tracks.source_range = tr(rt(50,25), rt(100,25))
for name, start, duration in [('Before',36,0), ('Head',36,24), ('Point',72,0), ('Tail',138,30), ('At End',144,0)]:
    edit.tracks.markers.append(otio.schema.Marker(name=name, marked_range=tr(rt(start,24),rt(duration,24))))
text = otio.adapters.write_to_string(edit, adapter_name='otio_json')
read = otio.adapters.read_from_string(text, adapter_name='otio_json')
assert read.tracks.trimmed_range() == tr(rt(50,25),rt(100,25))
assert read.tracks.markers[2].marked_range.start_time.to_seconds() == 3
assert read.tracks.markers[3].marked_range.end_time_exclusive().to_seconds() == 7
print(text)
`], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: referenceRoot, PYTHONDONTWRITEBYTECODE: '1' } });
}

test('OTIO File Open retains sequence markers and clipped ranges on the visible root Stack clock', async () => {
	let next = 0;
	const fixture = createFixture({ createStableId: prefix => `${prefix}-${++next}` });
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([referenceTimeline()], 'Review.otio'));
	assert.ok(result);
	assert.ok(validateCurrentAudioEditorProject(result.project));
	assert.deepEqual(result.project.timelineAnnotations.map(marker => {
		assert.ok(marker.anchor === 'sample');
		return marker.kind === 'marker' ? [marker.name, marker.positionFrame] : [marker.name, marker.startFrame, marker.endFrame];
	}), [['Head', 0, 24000], ['Point', 48000], ['Tail', 180000, 192000]]);
	const startTimecode = result.project.sequences[0]?.startTimecode;
	assert.ok(startTimecode && typeof startTimecode === 'object' && 'hours' in startTimecode);
	assert.equal(startTimecode.hours, 1);
	const clip = result.project.clips[0];
	assert.ok(clip?.kind === 'video');
	assert.equal(clip.sourceInFrame, 50);
	assert.ok(result.report.items.some(item => item.code === 'otio.programme-markers-omitted' && item.data.count === 2));
});
