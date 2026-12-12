/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	composeProductVideoVisualPreviewLayers,
} from '../src/common/editor/ui/workspace/product-video-visual-preview-composition.ts';
import { beginVideoPreviewRenderLedger } from '../src/common/editor/ui/video-preview-render-ledger.js';
import { DEFAULT_VIDEO_CLIP_COMPOSITION } from '../src/common/editor/video-clip-composition.ts';
import { resolveVideoRenderDescription } from '../src/common/editor/video-render-description.ts';
import type {
	ProductVideoVisualPreviewFrame,
} from '../src/common/editor/ui/workspace/product-video-visual-preview-runtime.ts';

test('product visual layers join media painter order and adjustments execute as layer effects', () => {
	const media = [{
		trackId: 'background', trackIndex: 2,
		entries: [{ clipId: 'video', effects: [{
			id: 'adjust-brightness', type: 'color-adjust', enabled: true,
			params: { brightness: 0.25, contrast: 1, saturation: 1, gamma: 1, hueDegrees: 0 },
		}] }],
	}];
	const frame = visualFrame();
	const layers = composeProductVideoVisualPreviewLayers(media, frame);
	assert.deepEqual(layers.map(({ trackId }) => trackId), ['background', 'foreground']);
	assert.deepEqual(layers[0].effects, [{
		id: 'adjust-brightness', type: 'color-adjust', enabled: true,
		params: { brightness: 0.25, contrast: 1, saturation: 1, gamma: 1, hueDegrees: 0 },
	}]);
	assert.deepEqual(layers[0].entries[0]?.effects, [],
		'adjustment-owned effects execute once at layer scope, not again on their inventory clip');
	assert.equal(Object.isFrozen(layers), true);
	assert.equal(Object.isFrozen(layers[0].effects), true);
});

test('product visual composition rejects every unexplained or ambiguous active state', () => {
	const frame = visualFrame();
	assert.throws(() => composeProductVideoVisualPreviewLayers([], {
		...frame,
		ledger: { ...frame.ledger, consumedNodeIds: [], omittedNodeIds: ['render:visual:title'] },
	}), /unexplained omissions/iu);
	assert.throws(() => composeProductVideoVisualPreviewLayers([{
		trackId: 'foreground', trackIndex: 0, entries: [{ clipId: 'video' }],
	}], frame), /ambiguous active layers/iu);
	assert.throws(() => composeProductVideoVisualPreviewLayers([], {
		...frame,
		adjustments: [{ ...frame.adjustments[0]!, opacity: 0.5 }],
	}), /unconsumed presentation/iu);
});

test('ordinary programme playback keeps an authored layer order across native and generated pictures', () => {
	const description = (compositingOrder: number) => resolveVideoRenderDescription({
		composition: { ...DEFAULT_VIDEO_CLIP_COMPOSITION, compositingOrder },
		sourceDisplaySize: { width: 1920, height: 1080 }, canvas: { width: 1920, height: 1080 },
	});
	const frame = visualFrame();
	const layers = composeProductVideoVisualPreviewLayers([
		{ trackId: 'native-behind', trackIndex: 1, entries: [{ clipId: 'behind', renderDescription: description(-1) }] },
		{ trackId: 'native-raised', trackIndex: 2, entries: [{ clipId: 'raised', renderDescription: description(1) }] },
	], { ...frame, adjustments: [] });
	assert.deepEqual(layers.map(({ trackId }) => trackId), ['native-behind', 'foreground', 'native-raised']);
});

test('one visual adjustment fans out to multiple target tracks with distinct preview ledger ownership', () => {
	const frame = visualFrame();
	const layers = composeProductVideoVisualPreviewLayers([{
		trackId: 'background', trackIndex: 2, entries: [{ clipId: 'background-clip', effects: [] }],
	}, {
		trackId: 'middle', trackIndex: 1, entries: [{ clipId: 'middle-clip', effects: [] }],
	}], {
		...frame,
		adjustments: [{ ...frame.adjustments[0]!, targetTrackIds: ['background', 'middle'] }],
	});
	assert.deepEqual(layers.slice(0, 2).map(({ effects }) => effects?.map((effect) => (
		(effect as { id: string }).id
	))), [['adjust-brightness'], ['adjust-brightness']]);
	const ledger = beginVideoPreviewRenderLedger(layers, new Set(['color-adjust']));
	assert.equal(ledger.effects.size, 2);
	assert.equal(new Set(ledger.effects.keys()).size, 2);
});

function visualFrame(): ProductVideoVisualPreviewFrame {
	return {
		layers: [{
			trackId: 'foreground', trackIndex: 0,
			entries: [{ clipId: 'title', effects: [] }],
		}],
		adjustments: [{
			nodeId: 'render:visual:adjustment', targetTrackIds: ['background'],
			effects: [{
				id: 'adjust-brightness', type: 'color-adjust', enabled: true,
				params: { brightness: 0.25, contrast: 1, saturation: 1, gamma: 1, hueDegrees: 0 },
			}],
			opacity: 1, blendMode: 'normal', maskIds: [],
		}],
		activeFreezeNodeIds: [], availablePresetIds: [],
		ledger: {
			requestedNodeIds: ['render:visual:title'],
			consumedNodeIds: ['render:visual:title'], omittedNodeIds: [],
		},
	};
}
