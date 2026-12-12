/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';

test('opening a Hindenburg session imports authored markers without exposing the saved selection', async () => {
	const xml = `<Session Samplerate="44100"><AudioPool/><Tracks/><Markers>
		<Marker Id="1" Name="Entrée" Time="00.000"/>
		<Marker Id="2" Name="Sortie" Time="1:15.250"/>
		<Marker Id="3" Name="Intro" Time="01:02.500"/>
		<Marker Id="9" Name="Épilogue" Time="1:10:22.276"/>
	</Markers></Session>`;
	let next = 0;
	const fixture = createFixture({ createStableId: prefix => `${prefix}-${++next}` });
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([xml], 'Podcast.nhsx'));
	assert.ok(result);
	assert.ok(validateCurrentAudioEditorProject(result.project));
	assert.deepEqual(result.project.timelineAnnotations.map(marker => {
		assert.ok(marker.kind === 'marker' && marker.anchor === 'sample');
		return [marker.name, marker.positionFrame];
	}),
		[['Intro', 2756250], ['Épilogue', 186202372]]);
	assert.ok(result.report.items.some(item => item.code === 'hindenburg.markers-omitted'));
});
