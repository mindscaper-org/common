/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAudacity41Macro, serializeAudacity41Macro } from '../src/common/editor/macro-script/audacity-41-macro.ts';
import { readEffectMacroInterchangeFile } from '../src/common/editor/ui/inspector/effect-macro-interchange-files.ts';
import { nativeEffectId } from '../src/common/editor/aup4-effect-profiles.js';

const echoCommand = 'command://effects/apply/Effect_Audacity_Audacity_Echo_Built-in%20Effect%3A%20Echo';
const selectTime = 'command://trackedit/select-time';
const idFactory = (prefix: string, index = 0) => prefix + '-' + String(index);

test('Audacity JSON macros resolve known factory choices and retain unresolved preset steps', () => {
	const reverb = `command://effects/apply/${encodeURIComponent(String(nativeEffectId('Reverb')))}`;
	const unresolved = { command: reverb, params: { Use_Preset: 'User Preset:Acoustic' } };
	const result = parseAudacity41Macro(JSON.stringify({ metadata: { fileVersion: '1.0' }, name: 'Presets', steps: [
		{ command: echoCommand, params: { 'Use Preset': '<Factory Defaults>' } },
		{ command: reverb, params: { Use_Preset: 'Factory Preset:Acoustic' } },
		unresolved,
	] }), { idFactory });
	assert.deepEqual(result.effects[0]?.params, { delaySeconds: 1, decay: 0.5 });
	assert.partialDeepStrictEqual(result.effects[1]?.params, { roomSize: 50, reverberance: 75, wetGainDb: -14 });
	assert.deepEqual(result.unavailableCommands, [reverb]);
	const exported = JSON.parse(serializeAudacity41Macro(result.name, result.effects));
	assert.deepEqual(exported.steps[2], unresolved);
	assert.doesNotMatch(JSON.stringify(exported.steps.slice(0, 2)), /Use[_ ]Preset/u);
	assert.deepEqual(parseAudacity41Macro(JSON.stringify(exported), { idFactory }), result);
});

test('renamed Audacity macro files are imported using the document format', async () => {
	const native = {
		metadata: { fileVersion: '1.0' }, name: 'Editorial pass',
		steps: [{ command: 'command://trackedit/select-all', params: {} }, { macro: 'Cleanup' }],
	};
	const renamedNative = await readEffectMacroInterchangeFile(new File([JSON.stringify(native)], 'Editorial.txt'), 'Fallback');
	assert.deepEqual(JSON.parse(serializeAudacity41Macro(renamedNative.name, renamedNative.effects)), native);

	const renamedText = await readEffectMacroInterchangeFile(new File(['\nNewMonoTrack:\n'], 'Track setup.aumacro'), 'Fallback');
	assert.equal(renamedText.name, 'Track setup');
	assert.deepEqual(JSON.parse(serializeAudacity41Macro(renamedText.name, renamedText.effects)).steps,
		[{ command: 'command://trackedit/new-mono-track', params: {} }]);
	const textWithHeading = await readEffectMacroInterchangeFile(new File(['{Track setup}\nNewMonoTrack:\n'], 'Track setup.txt'), 'Fallback');
	assert.equal(serializeAudacity41Macro(textWithHeading.name, textWithHeading.effects),
		serializeAudacity41Macro(renamedText.name, renamedText.effects));
	await assert.rejects(readEffectMacroInterchangeFile(new File(['{ "steps": [] }'], 'Missing metadata.txt'), 'Fallback'), /macro metadata/u);
});

test('preserves references and unavailable steps in Audacity 4.1 document order', () => {
	const retained = [{ macro: 'Cleanup' }, { custom: 'future-command', data: { mode: ['one', 2, null] } },
		{ command: 'command://export/export-audio', params: { outputs: ['left', 'right'] } }];
	const result = parseAudacity41Macro(JSON.stringify({
		metadata: { fileVersion: '1.0', audacityVersion: '4.1.0' },
		name: 'Editorial pass',
		steps: [
			{ command: selectTime, params: { start: 0.1, end: 0.6, relativeTo: 'ProjectStart' } },
			retained[0],
			{ command: echoCommand, params: { Delay: '0.25', Decay: '0.8' } },
			retained[1], retained[2],
		],
	}), { idFactory });
	assert.equal(result.name, 'Editorial pass');
	assert.equal(result.effects.length, 5);
	assert.deepEqual(result.effects[0]?.params, { start: 0.1, end: 0.6, relativeTo: 'project-start' });
	assert.deepEqual(result.effects[2]?.params, { delaySeconds: 0.25, decay: 0.8 });
	assert.deepEqual(result.unavailableCommands, ['future-command', 'command://export/export-audio']);
	const encoded = serializeAudacity41Macro(result.name, result.effects);
	const native: unknown = JSON.parse(encoded);
	assert.deepEqual(native, {
		metadata: { fileVersion: '1.0' }, name: 'Editorial pass',
		steps: [
			{ command: selectTime, params: { start: 0.1, end: 0.6, relativeTo: 'ProjectStart' } },
			retained[0],
			{ command: echoCommand, params: { Delay: '0.25', Decay: '0.8' } },
			retained[1], retained[2],
		],
	});
	assert.deepEqual(parseAudacity41Macro(encoded, { idFactory }), result);
});

test('admits supported effects and track commands outside the original allowlist', () => {
	const native = {
		metadata: { fileVersion: '1.0' }, name: 'Restore', steps: [
			{ command: 'command://effects/apply/Effect_Audacity_Audacity_Click%20removal_Built-in%20Effect%3A%20Click%20removal', params: { Threshold: '175', Width: '20' } },
			{ command: 'command://trackedit/delete-all-tracks-ripple', params: {} },
			{ command: 'command://trackedit/label-add', params: {} },
		],
	};
	const result = parseAudacity41Macro(JSON.stringify(native), { idFactory });
	assert.deepEqual(result.effects.map(step => step.type ?? step.command), ['audacity-click-removal', 'DeleteAllTracksRipple', 'AddLabel']);
	assert.deepEqual(JSON.parse(serializeAudacity41Macro(result.name, result.effects)), native);
});

test('an empty native macro remains an editable draft', () => {
	const encoded = serializeAudacity41Macro('Draft', []);
	assert.deepEqual(parseAudacity41Macro(encoded, { idFactory }).effects, []);
});

test('Audacity’s own Select and Export Audio custom steps retain their settings', () => {
	const native = {
		metadata: { fileVersion: '1.0' }, name: 'Deliver', steps: [
			{ custom: 'trackedit/select', data: { time: 'Range', relativeTo: 'ProjectEnd', start: -0.5, end: 0, tracks: 'All' } },
			{ custom: 'importexport/export/audio', data: { format: 'mp3', quality: 'abr-144', channels: 'Stereo', sampleRate: '44100', fileName: '{ProjectName}-mix' } },
		],
	};
	const result = parseAudacity41Macro(JSON.stringify(native), { idFactory });
	assert.deepEqual(result.unavailableCommands, []);
	assert.deepEqual(JSON.parse(serializeAudacity41Macro(result.name, result.effects)), native);
});

test('invalid input or version is refused before allocating an effect ID', () => {
	const macro = { metadata: { fileVersion: '1.0' }, name: 'Example', steps: [
		{ command: selectTime, params: { start: 1, end: 2 } },
		{ command: echoCommand, params: { Delay: { value: 0.25 } } },
	] };
	const options = { idFactory: () => { throw new Error('IDs were allocated'); } };
	assert.throws(() => parseAudacity41Macro(JSON.stringify(macro), options), /parameter/i);
	assert.throws(() => parseAudacity41Macro(JSON.stringify({ ...macro, metadata: { fileVersion: '2.0' } }), options), /version/i);
});
