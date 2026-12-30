import assert from 'node:assert/strict';
import test from 'node:test';

import {
	resolveWorkspacePanelDropIntent,
	resolveWorkspacePanelDropPreview,
} from '../src/common/editor/ui/workspace/workspace-panel-drop-model.ts';

const bounds = Object.freeze({
	left: 40,
	top: 90,
	width: 300,
	height: 300,
});

test('side dock targets split vertically into before, tab, and after thirds', () => {
	for (const dock of ['left', 'right'] as const) {
		for (const [input, expected] of [
			[90, 'before'],
			[190, 'before'],
			[190.01, 'tab'],
			[290, 'tab'],
			[290.01, 'after'],
			[390, 'after'],
		] as const) {
			assert.equal(resolveWorkspacePanelDropIntent(dock, { x: 100, y: input }, bounds), expected);
		}
	}
});

test('top and bottom dock targets split horizontally into before, tab, and after thirds', () => {
	for (const dock of ['top', 'bottom']) {
		for (const [input, expected] of [
			[40, 'before'],
			[140, 'before'],
			[140.01, 'tab'],
			[240, 'tab'],
			[240.01, 'after'],
			[340, 'after'],
		] as const) {
			assert.equal(resolveWorkspacePanelDropIntent(dock, { x: input, y: 120 }, bounds), expected);
		}
	}
});

test('drop intent excludes hidden targets and outside points', () => {
	assert.equal(resolveWorkspacePanelDropIntent('left', { x: 39.99, y: 100 }, bounds), null);
	assert.equal(resolveWorkspacePanelDropIntent('left', { x: 100, y: 390.01 }, bounds), null);
	assert.equal(resolveWorkspacePanelDropIntent('left', { x: 100, y: 100 }, {
		...bounds,
		height: 0,
	}), null);
});

test('side previews use the corresponding half or the complete target', () => {
	assert.deepEqual(resolveWorkspacePanelDropPreview('left', 'before', bounds), {
		left: 40,
		top: 90,
		width: 300,
		height: 150,
	});
	assert.deepEqual(resolveWorkspacePanelDropPreview('right', 'tab', bounds), bounds);
	assert.deepEqual(resolveWorkspacePanelDropPreview('right', 'after', bounds), {
		left: 40,
		top: 240,
		width: 300,
		height: 150,
	});
});

test('top and bottom previews use the corresponding half or the complete target', () => {
	for (const dock of ['top', 'bottom']) {
		assert.deepEqual(resolveWorkspacePanelDropPreview(dock, 'before', bounds), {
			left: 40,
			top: 90,
			width: 150,
			height: 300,
		});
		assert.deepEqual(resolveWorkspacePanelDropPreview(dock, 'tab', bounds), bounds);
		assert.deepEqual(resolveWorkspacePanelDropPreview(dock, 'after', bounds), {
			left: 190,
			top: 90,
			width: 150,
			height: 300,
		});
	}
});


test('side dock edges place panels in adjacent columns while the center keeps vertical splitting', () => {
	for (const dock of ['left', 'right']) {
		for (const [input, expected] of [
			[44, 'left'],
			[336, 'right'],
			[190, 'tab'],
		] as const) {
			assert.equal(resolveWorkspacePanelDropIntent(dock, { x: input, y: 240 }, bounds), expected);
		}
		assert.deepEqual(resolveWorkspacePanelDropPreview(dock, 'left', bounds), { ...bounds, width: 150 });
		assert.deepEqual(resolveWorkspacePanelDropPreview(dock, 'right', bounds), { ...bounds, left: 190, width: 150 });
	}
});
