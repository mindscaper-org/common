/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAudacity41Macro, serializeAudacity41Macro } from '../src/common/editor/macro-script/audacity-41-macro.ts';

const echoCommand = 'command://effects/apply/Effect_Audacity_Audacity_Echo_Built-in%20Effect%3A%20Echo';
const selectTime = 'command://trackedit/select-time';
const idFactory = (prefix: string, index = 0) => prefix + '-' + String(index);

test('import native Audacity 4.1 JSON and surface unsupported steps in document order', () => {
	const result = parseAudacity41Macro(JSON.stringify({
		metadata: { fileVersion: '1.0', audacityVersion: '4.1.0' },
		name: 'Editorial pass',
		steps: [
			{ command: selectTime, params: { start: 0.1, end: 0.6, relativeTo: 'ProjectStart' } },
			{ macro: 'Cleanup' },
			{ command: echoCommand, params: { Delay: '0.25', Decay: '0.8' } },
			{ custom: 'future-command', data: [] },
			{ command: 'command://export/export-audio', params: {} },
		],
	}), { idFactory });
	assert.equal(result.name, 'Editorial pass');
	assert.deepEqual(result.effects.map(({ params }) => params), [
		{ start: 0.1, end: 0.6, relativeTo: 'project-start' },
		{ delaySeconds: 0.25, decay: 0.8 },
	]);
	assert.deepEqual(result.ignoredCommands, ['Cleanup', 'future-command', 'command://export/export-audio']);
	const encoded = serializeAudacity41Macro(result.name, result.effects);
	const native: unknown = JSON.parse(encoded);
	assert.deepEqual(native, {
		metadata: { fileVersion: '1.0' }, name: 'Editorial pass',
		steps: [
			{ command: selectTime, params: { start: 0.1, end: 0.6, relativeTo: 'ProjectStart' } },
			{ command: echoCommand, params: { Delay: '0.25', Decay: '0.8' } },
		],
	});
	assert.deepEqual(parseAudacity41Macro(encoded, { idFactory }), { ...result, ignoredCommands: [] });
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
