/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import { createDeliveryPresetService } from '../src/common/editor/controller/export/delivery-preset-service.ts';
import { applyMediaChannelMapping } from '../src/common/editor/media-export.js';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { elementByTag, mountedExportDialog } from './helpers/audio-editor-export-dialog-fixture.ts';
import { reactProps } from './helpers/react-test-dom.ts';

const stereoIdentity = { channels: [
	{ inputs: [{ channel: 0, gain: 1 }] },
	{ inputs: [{ channel: 1, gain: 1 }] },
] };

test('new Custom WAV output uses the mapping editor’s identity when the operator has made no edits', async context => {
	const fixture = await mountedExportDialog();
	context.after(async () => { await fixture.unmount(); });
	await fixture.chooseChannels('custom');
	assert.equal(fixture.dom.find('[data-export-channel-mapping]'), null);
	await fixture.startExport();
	assert.equal(fixture.dom.find('[role="alert"]')?.textContent ?? '', '');
	assert.equal(fixture.requests.length, 1);
	assert.equal(fixture.requests[0]?.format, 'wav');
	assert.deepEqual(fixture.requests[0]?.channelMapping, stereoIdentity);
	const input = [Float32Array.of(.25, -.5, .75), Float32Array.of(-.25, .625, -.375)];
	assert.deepEqual(applyMediaChannelMapping(input, fixture.requests[0]?.channelMapping), input);
});

test('Save As keeps the new Custom routing through the required preset library write', async context => {
	const durable: unknown[] = [];
	const presetService = createDeliveryPresetService({ state: {}, createId: () => 'identity',
		persistSetting: (_key, value) => { durable.push(value); } });
	const fixture = await mountedExportDialog({ presetService });
	context.after(async () => { await fixture.unmount(); });
	await fixture.chooseChannels('custom');
	const save = fixture.dom.one(`[aria-label="${ENGLISH_COPY.saveEffectPreset}"]`);
	await fixture.click(save);
	const body = fixture.dom.container.ownerDocument.body;
	const saveAs = body.querySelectorAll('[role="menuitem"]').find(item => item.textContent === ENGLISH_COPY.saveEffectPresetAs);
	assert.ok(saveAs);
	await fixture.click(saveAs);
	const naming = body.querySelector('[data-preset-name-dialog]');
	assert.ok(naming);
	const name = elementByTag(naming, 'input');
	await act(async () => { reactProps(name).onChange({ target: { value: 'Default custom' } }); });
	const form = elementByTag(naming, 'form');
	await act(async () => { reactProps(form).onSubmit({ preventDefault() {} }); await presetService.flush(); });
	assert.equal(fixture.dom.find('[role="alert"]')?.textContent ?? '', '');
	assert.equal(durable.length, 1);
	assert.deepEqual(presetService.apply('identity').settings?.channelMapping, stereoIdentity);
});

test('reselecting Custom restores the authored map after switching through Mono and Stereo', async context => {
	const fixture = await mountedExportDialog();
	context.after(async () => { await fixture.unmount(); });
	await fixture.chooseChannels('custom');
	await fixture.click(fixture.editMappingButton());
	await fixture.click(fixture.mappingCell(1, 0));
	await fixture.click(fixture.mappingCell(1, 1));
	await fixture.click(elementByTag(fixture.dom.one('[data-export-channel-mapping-action="apply"]'), 'button'));
	for (const mapping of ['mono', 'stereo']) {
		await fixture.chooseChannels(mapping);
		await fixture.startExport();
		assert.equal(fixture.requests.at(-1)?.channelMapping, mapping);
	}
	await fixture.chooseChannels('custom');
	await fixture.startExport();
	assert.deepEqual(fixture.requests.at(-1)?.channelMapping, {
		channels: [{ inputs: [{ channel: 0, gain: 1 }, { channel: 1, gain: 1 }] }, { inputs: [] }],
	});
});

test('a project wider than the codec can still edit and deliver a supported Custom map', async context => {
	const fixture = await mountedExportDialog({ masterChannels: 4 });
	context.after(async () => { await fixture.unmount(); });
	await fixture.chooseFormat('MP3');
	await fixture.chooseChannels('custom');
	assert.equal(fixture.editMappingButton().hasAttribute('disabled'), false);
	await fixture.startExport();
	assert.equal(fixture.requests.length, 0);
	await fixture.click(fixture.editMappingButton());
	assert.equal(fixture.mappingCell(3, 3).getAttribute('aria-checked'), 'true');
	const outputs = elementByTag(fixture.dom.one('[data-export-channel-mapping-field="outputs"]'), 'input');
	await act(async () => { reactProps(outputs).onChange({ target: { value: '2' } }); });
	await fixture.click(fixture.mappingCell(3, 1));
	await fixture.click(elementByTag(fixture.dom.one('[data-export-channel-mapping-action="apply"]'), 'button'));
	await fixture.startExport();
	assert.equal(fixture.requests.length, 1);
	assert.equal(fixture.requests[0]?.format, 'mp3');
	assert.deepEqual(fixture.requests[0]?.channelMapping, { channels: [
		{ inputs: [{ channel: 0, gain: 1 }] },
		{ inputs: [{ channel: 1, gain: 1 }, { channel: 3, gain: 1 }] },
	] });
});
