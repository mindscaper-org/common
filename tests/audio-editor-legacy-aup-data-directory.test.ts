/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { decodeLegacyAupProject, LegacyAupError } from '../src/common/editor/aup-legacy.js';
import { convertLegacyAupToProject } from '../src/common/editor/aup-legacy-conversion.js';

function nativeProject(projname: string, reference = 'e0000.au') {
	return new File([`<project rate="48000" projname="${projname}"><wavetrack name="Voice" rate="48000"><waveclip offset="2">
		<sequence numsamples="3"><waveblock start="0"><silentblockfile len="1"/></waveblock>
		<waveblock start="1"><simpleblockfile filename="${reference}" len="2"/></waveblock></sequence>
		</waveclip></wavetrack></project>`], 'Session.aup');
}

function selectedBlock(path: string, first: number) {
	const bytes = new ArrayBuffer(32);
	const view = new DataView(bytes);
	for (const [index, value] of [0x2e736e64, 24, 8, 6, 48_000, 1].entries()) view.setUint32(index * 4, value);
	view.setFloat32(24, first);
	view.setFloat32(28, -first);
	return Object.defineProperty(new File([bytes], path.split('/').at(-1)!), 'webkitRelativePath', { value: path });
}

test('legacy AUP resolves duplicated block names from the authored selected data directory', async () => {
	const chosen = selectedBlock('Transfer_data/Original_data/e00/d00/e0000.au', 0.125);
	const orphan = selectedBlock('Transfer_data/Original_data/e00/d00/e0001.au', 0.25);
	const fromRenamedProject = selectedBlock('Transfer_data/Session_data/e00/d00/e0000.au', 0.75);
	const decoded = await decodeLegacyAupProject(nativeProject('Original_data'), [fromRenamedProject, orphan, chosen]);
	assert.deepEqual(new Set(decoded.consumedDataFiles), new Set([chosen, orphan]));
	const imported = convertLegacyAupToProject(decoded);
	assert.deepEqual(imported.sources[0]?.channels[0], Float32Array.of(0, 0.125, -0.125));
	assert.equal(imported.project.clips[0]?.timelineStartFrame, 96_000);
	assert.equal(imported.project.clips[0]?.durationFrames, 3);
});

test('legacy AUP recognizes a data directory named after its selected project when the authored directory is absent', async () => {
	const chosen = selectedBlock('Transfer/Session_data/e00/d00/e0000.au', 0.25);
	const unrelated = selectedBlock('Transfer/Backup_data/e00/d00/e0000.au', 0.75);
	const decoded = await decodeLegacyAupProject(nativeProject('Original_data'), [unrelated, chosen]);
	assert.deepEqual(decoded.consumedDataFiles, [chosen]);
});

test('the authored directory spelling distinguishes case-distinct sibling packages', async () => {
	const chosen = selectedBlock('Transfer/Original_data/e0000.au', 0.125);
	const other = selectedBlock('Transfer/ORIGINAL_DATA/e0000.au', 0.75);
	const decoded = await decodeLegacyAupProject(nativeProject('Original_data'), [other, chosen]);
	assert.deepEqual(decoded.consumedDataFiles, [chosen]);
	await assert.rejects(decodeLegacyAupProject(nativeProject('original_data'), [other, chosen]),
		(error: unknown) => error instanceof LegacyAupError && error.code === 'AMBIGUOUS_BLOCK_FILE');
});

test('an absent managed block cannot bind a namesake from another selected package', async () => {
	const orphan = selectedBlock('Transfer/Original_data/e00/d00/e0001.au', 0.25);
	const unrelated = selectedBlock('Transfer/Session_data/e00/d00/e0000.au', 0.75);
	await assert.rejects(decodeLegacyAupProject(nativeProject('Original_data'), [orphan, unrelated]),
		(error: unknown) => error instanceof LegacyAupError && error.code === 'MISSING_BLOCK_FILES');
});

test('an authorized project directory location disambiguates two copies of the same data folder', async () => {
	const chosen = selectedBlock('Transfer/Right/Original_data/e00/d00/e0000.au', 0.25);
	const other = selectedBlock('Transfer/Left/Original_data/e00/d00/e0000.au', 0.75);
	const project = Object.defineProperty(nativeProject('Original_data'), 'webkitRelativePath', { value: 'Transfer/Right/Session.aup' });
	const decoded = await decodeLegacyAupProject(project, [other, chosen]);
	assert.deepEqual(decoded.consumedDataFiles, [chosen]);
	await assert.rejects(decodeLegacyAupProject(nativeProject('Original_data'), [other, chosen]),
		(error: unknown) => error instanceof LegacyAupError && error.code === 'AMBIGUOUS_BLOCK_FILE');
});

test('a project-relative path can disambiguate block names inside the selected data folder', async () => {
	const chosen = selectedBlock('Transfer/Original_data/e00/d00/e0000.au', 0.125);
	const other = selectedBlock('Transfer/Original_data/e00/d01/e0000.au', 0.75);
	const decoded = await decodeLegacyAupProject(nativeProject('Original_data', 'e00/d00/e0000.au'), [other, chosen]);
	const imported = convertLegacyAupToProject(decoded);
	assert.deepEqual(imported.sources[0]?.channels[0], Float32Array.of(0, 0.125, -0.125));
	await assert.rejects(decodeLegacyAupProject(nativeProject('Original_data'), [other, chosen]),
		(error: unknown) => error instanceof LegacyAupError && error.code === 'AMBIGUOUS_BLOCK_FILE');
});

test('managed block decoding stops before reading a second file after cancellation', async () => {
	const controller = new AbortController();
	const first = selectedBlock('Original_data/e00/d00/e0000.au', 0.125);
	const second = selectedBlock('Original_data/e00/d00/e0001.au', 0.25);
	const xml = `<project rate="48000" projname="Original_data"><wavetrack><waveclip><sequence numsamples="4">
		<waveblock start="0"><simpleblockfile filename="e0000.au" len="2"/></waveblock>
		<waveblock start="2"><simpleblockfile filename="e0001.au" len="2"/></waveblock></sequence></waveclip></wavetrack></project>`;
	let secondReads = 0;
	const firstBytes = await first.arrayBuffer();
	Object.defineProperty(first, 'arrayBuffer', { value: async () => { controller.abort(); return firstBytes; } });
	Object.defineProperty(second, 'arrayBuffer', { value: async () => { secondReads++; return new ArrayBuffer(0); } });
	await assert.rejects(decodeLegacyAupProject(new File([xml], 'Session.aup'), [first, second], { signal: controller.signal }),
		{ name: 'AbortError' });
	assert.equal(secondReads, 0);
});
