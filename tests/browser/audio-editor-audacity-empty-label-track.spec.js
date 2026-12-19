/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseFileAction, trackNameText } from './audio-editor-test-helpers.js';
import { persistedProject } from './helpers/complex-editing-workflows.js';
import { createAudacityEmptyLabelTrackFixture } from '../helpers/audacity-empty-label-track-fixture.ts';

for (const generation of ['aup3', 'aup4']) test(`File Import retains an empty Audacity ${generation} label track in the native track order`, async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	const chooser = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Import');
	const picker = await chooser;
	expect((await picker.element().getAttribute('accept'))?.split(',')).toContain(`.${generation}`);
	await picker.setFiles({
		name: `Prepared cue track.${generation}`,
		mimeType: 'application/x-audacity-project',
		buffer: Buffer.from(createAudacityEmptyLabelTrackFixture(generation)),
	});
	await expect(trackNameText(editor)).toHaveText(['Audio before', 'Cues later', 'Audio after'], { timeout: 30_000 });
	const id = await editor.getAttribute('data-project-id');
	await expect.poll(async () => {
		const project = await persistedProject(page, id);
		return project && {
			labelTracks: project.tracks.filter(({ type }) => type === 'label').map(({ name, labels }) => [name, labels.length]),
			markers: project.timelineAnnotations.map(({ name, positionFrame }) => [name, positionFrame]),
		};
	}).toEqual({ labelTracks: [['Cues later', 0]], markers: [['Imported cue', 24_000]] });
});
