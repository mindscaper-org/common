/* SPDX-License-Identifier: AGPL-3.0-only */
import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseNestedCommandAction, disableNativeSavePicker, importFiles, waitForProjectActivation } from './audio-editor-test-helpers.js';
import { persistedProject } from './helpers/complex-editing-workflows.js';
import { exportSamples } from './helpers/round2-audio-export.js';
import { encodeWav } from '../../src/common/editor/wav.js';
import { fcpxmlContainedTrim } from '../helpers/fcpxml-contained-trim-fixture.ts';
import { createFixtureSamples } from '../helpers/generated-fixture-arrays.ts';

test('File Import trims synchronized FCPXML audio to the visible container', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const channel = createFixtureSamples(6 * 48000, frame => .1 + .01 * Math.floor(frame / 48000));
	await importFiles(editor, [{ name: 'Trim.fcpxml', mimeType: 'application/xml', buffer: Buffer.from(fcpxmlContainedTrim('sync-clip', true)) },
		{ name: 'dialogue.wav', mimeType: 'audio/wav', buffer: Buffer.from(encodeWav([channel], { sampleRate: 48000, float: true })) }]);
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(editor).not.toHaveAttribute('data-edit-block-reason', 'importing');
	await waitForProjectActivation(editor);
	const pcm = await exportSamples(page, editor, { includeTail: false });
	expect(pcm.length).toBe(96000);
	expect(pcm[24000]).toBeCloseTo(.12 / Math.sqrt(2), 4);
	expect(pcm[72000]).toBeCloseTo(.13 / Math.sqrt(2), 4);
});

test('File Import keeps FCPXML markers editable at their visible source-clock positions', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	const session = `<fcpxml version="1.10"><resources><format id="format" frameDuration="1/25s"/>
		<asset id="audio" name="Dialogue" start="20s" duration="2s" hasAudio="1" audioChannels="1" audioRate="48000">
			<media-rep kind="original-media" src="file:///dialogue.wav"/>
		</asset></resources><library><event name="Event"><project name="Marked edit">
			<sequence format="format" duration="1s" audioRate="48k"><spine>
				<asset-clip ref="audio" offset="0s" start="21s" duration="1s">
					<marker start="85/4s" value="Slate"/>
					<chapter-marker start="43/2s" duration="1/25s" value="Chapter"/>
				</asset-clip>
			</spine></sequence></project></event></library></fcpxml>`;
	await importFiles(editor, [{ name: 'Marked.fcpxml', mimeType: 'application/xml', buffer: Buffer.from(session) },
		{ name: 'dialogue.wav', mimeType: 'audio/wav', buffer: Buffer.from(encodeWav([new Float32Array(96000).fill(.25)], { sampleRate: 48000, float: true })) }]);
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await waitForProjectActivation(editor);
	await chooseNestedCommandAction(page, editor, 'Window', ['Markers']);
	const panel = editor.getByRole('region', { name: 'Markers', exact: true });
	await expect(panel.getByRole('button', { name: /^Chapter.*Region/u })).toBeVisible();
	await panel.getByRole('button', { name: /^Slate.*Marker/u }).press('Enter');
	const name = panel.getByRole('textbox', { name: 'Name', exact: true });
	await name.fill('Opening slate');
	await name.press('Enter');
	await expect(panel.getByRole('button', { name: /^Opening slate.*Marker/u })).toBeVisible();
	const projectId = await editor.getAttribute('data-project-id');
	await expect.poll(async () => {
		const project = await persistedProject(page, projectId);
		return project?.timelineAnnotations.map(annotation => [annotation.kind, annotation.name,
			annotation.positionFrame ?? annotation.startFrame, annotation.endFrame ?? null]);
	}).toEqual([['marker', 'Opening slate', 12000, null], ['region', 'Chapter', 24000, 25920]]);
});
