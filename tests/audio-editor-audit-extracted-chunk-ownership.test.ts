/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { chunkGroupForModulePath } from '../scripts/lib/build-chunk-groups.mjs';

for (const [name, input, expected] of [
	['the extracted centroid stream retains its optional frequency analysis owner', 'src/common/editor/frequency-waveform-centroid-stream.ts', 'editor-frequency-waveform'],
	['shared component copy context retains the design-system foundation owner', 'vendor/audacity-design-system/components/src/component-copy.ts', 'vendor-design-system'],
	['project filename identity retains the shared product profile owner', 'src/common/project-file-extensions.ts', 'product-profiles'],
] as const) {
	test(name, () => {
		assert.equal(chunkGroupForModulePath(input), expected);
	});
}

test('native project timing and render-plan construction retain their project foundation owner', () => {
	for (const name of ['editor-native-plan-timing-authority', 'editor-native-render-plan-authority',
		'editor-project-unified-render-professional', 'editor-project-unified-render-openfx', 'editor-project-unified-render-plan-native-media']) {
		assert.equal(chunkGroupForModulePath(`src/framescaper/${name}.ts`), 'framescaper-project-foundations');
	}
});

test('nested finishing shares its ownership and transition timing with the project runtime', () => {
	const foundations = chunkGroupForModulePath('src/framescaper/editor-project-finishing-runtime.ts');
	assert.equal(foundations, 'framescaper-project-foundations');
	assert.deepEqual([
		chunkGroupForModulePath('src/framescaper/editor-project-transition-duration.ts'),
		chunkGroupForModulePath('src/framescaper/nested-finishing-ownership.ts'),
		chunkGroupForModulePath('src/framescaper/editor-project-sequence-nested-picture.ts'),
	], [foundations, foundations, foundations]);
});
