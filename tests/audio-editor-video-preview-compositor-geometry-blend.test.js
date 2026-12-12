/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	VIDEO_PREVIEW_IDENTITY_POSITION_TRANSFORM,
	VIDEO_PREVIEW_IDENTITY_TEXTURE_TRANSFORM,
} from '../src/common/editor/ui/video-preview-geometry-shader.ts';
import {
	createVideoPreviewCompositor,
} from '../src/common/editor/ui/video-preview-compositor.js';
import { DEFAULT_VIDEO_CLIP_COMPOSITION } from '../src/common/editor/video-clip-composition.ts';
import { resolveVideoRenderDescription } from '../src/common/editor/video-render-description.ts';
import { primeVideoPreviewCompositorPool, synchronizeVideoPreviewCompositorLayers } from
	'../src/common/editor/ui/workspace/video-preview-compositor-pool.js';

import { createRecordingFixture } from './helpers/video-preview-compositor-recording.js';

const AUTHORED_DESCRIPTION = Object.freeze({
	crop: Object.freeze({
		normalized: Object.freeze({ left: 0.125, top: 0.125, right: 0.375, bottom: 0.375 }),
		sourcePixels: Object.freeze({ x: 100, y: 50, width: 400, height: 200 }),
	}),
	sourceDisplayToCanvas: Object.freeze([1, 0, 0, 1, 0, 0]),
	opacityStart: 0.25,
	opacityEnd: 0.75,
	blendMode: 'multiply',
	compositingOrder: 7,
});

test('the compositor forwards canonical affine and crop geometry to shader uniforms', () => {
	const fixture = createRecordingFixture();
	const compositor = createVideoPreviewCompositor(fixture.canvas);
	fixture.recording.reset();

	try {
		const report = compositor.render([{
			blendMode: 'multiply',
			entries: [{
				...entry('clip-authored'),
				intervalProgress: 0.5,
				renderDescription: AUTHORED_DESCRIPTION,
			}],
		}], { referenceWidth: 1_000, referenceHeight: 500 });
		const geometryDraw = fixture.recording.draws.find((draw) => (
			!isBlendProgram(draw.program)
			&& approximatelyEqual(draw.uniforms.u_position_transform, [
				0.8, 0, 0,
				0, 0.8, 0,
				-0.8, 0, 1,
			])
		));

		assert.ok(geometryDraw, 'the authored source-to-canvas matrix must reach a draw');
		assert.ok(approximatelyEqual(geometryDraw.uniforms.u_texture_transform, [
			0.5, 0, 0,
			0, 0.5, 0,
			0.125, 0.375, 1,
		]));
		assert.equal(geometryDraw.uniforms.u_opacity, 0.5);
		assert.deepEqual(report.composition, {
			requested: [{ clipId: 'clip-authored', blendMode: 'multiply' }],
			rendered: ['clip-authored'],
			fallbackRendered: [],
			omitted: [],
		});
	} finally {
		compositor.dispose();
	}
});

test('a specialized blend uses the completed normal layer as its backdrop', () => {
	const fixture = createRecordingFixture();
	const compositor = createVideoPreviewCompositor(fixture.canvas);
	fixture.recording.reset();

	try {
		const report = compositor.render([
			{ blendMode: 'normal', entries: [entry('clip-bottom')] },
			{ blendMode: 'multiply', entries: [entry('clip-top')] },
		], { referenceWidth: 1_000, referenceHeight: 500 });
		const blendDraws = fixture.recording.draws.filter((draw) => isBlendProgram(draw.program));

		assert.equal(report.status, 'rendered');
		assert.equal(report.renderedEntryCount, 2);
		assert.equal(blendDraws.length, 1);
		assert.deepEqual(blendDraws.map((draw) => draw.uniforms.u_blend_mode), [1]);
		assert.deepEqual(blendDraws.map((draw) => draw.framebuffer), [
			compositor.targets.compositionSwap.framebuffer,
		]);
		assert.deepEqual(blendDraws.map((draw) => draw.textures.get(fixture.gl.TEXTURE0)), [
			compositor.targets.composition.texture,
		]);
		assert.deepEqual(blendDraws.map((draw) => draw.textures.get(fixture.gl.TEXTURE1)), [
			compositor.targets.layer.texture,
		]);
	} finally {
		compositor.dispose();
	}
});

test('a reduced proxy preserves programme crop and rotation when it replaces the original texture', () => {
	const fixture = createRecordingFixture();
	const compositor = createVideoPreviewCompositor(fixture.canvas);
	const source = { id: 'portrait', width: 1080, height: 1920 };
	const renderCanvas = { width: 1920, height: 1080 };
	const composition = { ...DEFAULT_VIDEO_CLIP_COMPOSITION,
		crop: { left: 0.125, top: 0.25, right: 0.375, bottom: 0 },
		transform: { ...DEFAULT_VIDEO_CLIP_COMPOSITION.transform, rotationDegrees: 90, positionX: 0.75 },
	};
	const renderDescription = resolveVideoRenderDescription({ composition, sourceDisplaySize: source, canvas: renderCanvas });
	const timeline = { renderCanvas, clipStateById: new Map(), intervals: [{
		kind: 'composition', timelineStartFrame: 0, timelineEndFrame: 10,
		layers: [{ trackId: 'video', trackIndex: 0, clips: [{ role: 'single', clipId: 'shot',
			clip: { id: 'shot', kind: 'video' }, source, renderDescription, opacityStart: 1, opacityEnd: 1 }] }],
	}] };
	const targetLayers = [], pool = [], displaySizes = new Map();
	primeVideoPreviewCompositorPool(pool, 1);
	function render(usesProxy) {
		fixture.recording.reset();
		timeline.clipStateById.set('shot', { available: true, usesProxy });
		const media = { readyState: 4, videoWidth: usesProxy ? 540 : 1080, videoHeight: usesProxy ? 960 : 1920 };
		assert.equal(synchronizeVideoPreviewCompositorLayers(targetLayers, pool, timeline, 5,
			new Map([['shot', media]]), { effectsFor: (_clipId, effects) => effects }, displaySizes), true);
		const report = compositor.render(targetLayers, { referenceWidth: renderCanvas.width, referenceHeight: renderCanvas.height });
		assert.deepEqual(report.composition.rendered, ['shot']);
		const uniforms = fixture.recording.draws[0].uniforms;
		return { position: uniforms.u_position_transform, texture: uniforms.u_texture_transform };
	}
	try { assert.deepEqual(render(false), render(true)); }
	finally { compositor.dispose(); }
});

test('legacy entries retain contained identity geometry and default normal blending', () => {
	const fixture = createRecordingFixture();
	const compositor = createVideoPreviewCompositor(fixture.canvas);
	fixture.recording.reset();

	try {
		const report = compositor.render([{
			entries: [entry('clip-legacy')],
		}], { referenceWidth: 1_000, referenceHeight: 500 });
		const effectDraws = fixture.recording.draws.filter((draw) => !isBlendProgram(draw.program));
		const blendDraws = fixture.recording.draws.filter((draw) => isBlendProgram(draw.program));

		assert.equal(report.status, 'rendered');
		assert.equal(report.renderedEntryCount, 1);
		assert.equal('composition' in report, false);
		assert.ok(effectDraws.length >= 2);
		for (const draw of effectDraws) {
			assert.ok(approximatelyEqual(
				draw.uniforms.u_position_transform,
				VIDEO_PREVIEW_IDENTITY_POSITION_TRANSFORM,
			));
			assert.ok(approximatelyEqual(
				draw.uniforms.u_texture_transform,
				VIDEO_PREVIEW_IDENTITY_TEXTURE_TRANSFORM,
			));
		}
		assert.equal(effectDraws.length, 2, 'plain video needs one composition draw and one final pass');
		assert.equal(blendDraws.length, 0, 'normal single-entry layers blend in the composition target');
	} finally {
		compositor.dispose();
	}
});

test('plain previews allocate one full-size scratch target and preserve source-over opacity', () => {
	const fixture = createRecordingFixture();
	const compositor = createVideoPreviewCompositor(fixture.canvas);
	fixture.recording.reset();
	try {
		compositor.render([{ entries: [{ ...entry('plain'), opacity: 0.25 }] }]);
		assert.equal(fixture.recording.allocations.length, 1);
		assert.deepEqual(fixture.recording.blendFactors.at(-1), [
			fixture.gl.SRC_ALPHA, fixture.gl.ONE_MINUS_SRC_ALPHA,
			fixture.gl.ONE, fixture.gl.ONE_MINUS_SRC_ALPHA,
		]);
		assert.equal(fixture.recording.draws[0].uniforms.u_opacity, 0.25);
	} finally {
		compositor.dispose();
	}
});

test('crossfade entries retain additive layer accumulation before normal composition', () => {
	const fixture = createRecordingFixture();
	const compositor = createVideoPreviewCompositor(fixture.canvas);
	fixture.recording.reset();
	try {
		compositor.render([{ entries: [
			{ ...entry('outgoing'), opacity: 0.75 },
			{ ...entry('incoming'), opacity: 0.25 },
		] }]);
		assert.equal(fixture.recording.draws.filter((draw) => isBlendProgram(draw.program)).length, 1);
		assert.deepEqual(fixture.recording.blendFactors[0], [
			fixture.gl.SRC_ALPHA, fixture.gl.ONE, fixture.gl.ONE, fixture.gl.ONE,
		]);
		assert.equal(fixture.recording.allocations.length, 3, 'only layer and composition ping-pong targets are needed');
	} finally {
		compositor.dispose();
	}
});

test('unchanged video frames reuse effects while opacity, animated effects, and seeks keep updating', () => {
	const fixture = createRecordingFixture();
	const compositor = createVideoPreviewCompositor(fixture.canvas);
	const clip = { ...entry('cached'), effects: [{
		id: 'vignette', type: 'vignette', enabled: true, params: { amount: 0.5 },
	}] };
	Object.assign(clip.video, {
		currentTime: 0, paused: true, addEventListener() {}, removeEventListener() {},
	});
	const layers = [{ entries: [clip] }];
	try {
		compositor.render(layers);
		fixture.recording.reset();
		clip.opacity = 0.75;
		compositor.render(layers);
		assert.equal(fixture.recording.draws.length, 2, 'unchanged effects need only composition and delivery draws');
		assert.equal(fixture.recording.draws[0].uniforms.u_opacity, 0.75);
		fixture.recording.reset();
		clip.effects = [{ ...clip.effects[0], params: { amount: 0.6 } }];
		compositor.render(layers);
		assert.ok(fixture.recording.draws.length > 2, 'animated effect values must be evaluated');
		fixture.recording.reset();
		clip.video.currentTime = 1;
		compositor.render(layers);
		assert.ok(fixture.recording.draws.length > 2, 'a newly presented source frame invalidates the cached result');
	} finally {
		compositor.dispose();
	}
});

test('each reusable effected clip retains its own completed result', () => {
	for (const opaqueFirst of [false, true]) {
		const fixture = createRecordingFixture();
		const compositor = createVideoPreviewCompositor(fixture.canvas);
		const effects = [{ id: 'vignette', type: 'vignette', enabled: true, params: { amount: 0.5 } }];
		const layers = ['bottom', 'top'].map((id, index) => {
			const clip = { ...entry(id), effects: effects.map((effect) => ({ ...effect, id: `${id}-vignette` })) };
			if (opaqueFirst && index === 0) clip.video.drawable = {};
			else Object.assign(clip.video, {
				currentTime: 0, paused: true, addEventListener() {}, removeEventListener() {},
			});
			return { entries: [clip] };
		});
		try {
			compositor.render(layers);
			fixture.recording.reset();
			compositor.render(layers);
			assert.equal(fixture.recording.draws.length, opaqueFirst ? 5 : 3,
				'reusable clips need only composition draws; opaque drawables still evaluate their effects');
		} finally {
			compositor.dispose();
		}
	}
});

test('a changed second clip invalidates only its effects and reuses its allocated result target', () => {
	const fixture = createRecordingFixture();
	const compositor = createVideoPreviewCompositor(fixture.canvas);
	const layers = ['bottom', 'top'].map((id) => ({ entries: [cachedEntry(id)] }));
	const second = layers[1].entries[0];
	try {
		compositor.render(layers);
		const retainedTextures = [fixture.recording.draws[2], fixture.recording.draws[6]]
			.map((draw) => draw.framebuffer);
		for (const change of [
			() => { second.video.currentTime = 1; },
			() => { second.video.src = 'replacement.webm'; },
			() => { second.effects = [{ ...second.effects[0], params: { amount: 0.8 } }]; },
		]) {
			change();
			fixture.recording.reset();
			compositor.render(layers);
			assert.equal(fixture.recording.draws.length, 6, 'only the changed clip runs its stack and cache copy');
			assert.equal(fixture.recording.draws[3].framebuffer, retainedTextures[1]);
			assert.equal(fixture.recording.allocations.length, 0, 'source and effect edits reuse owned targets');
			fixture.recording.reset();
			compositor.render(layers);
			assert.equal(fixture.recording.draws.length, 3, 'the refreshed second result is retained');
		}
	} finally {
		compositor.dispose();
	}
});

test('the compositor releases departed effect targets, resizes them and disposes each once', () => {
	const fixture = createRecordingFixture();
	const compositor = createVideoPreviewCompositor(fixture.canvas);
	const layers = ['bottom', 'top'].map((id) => ({ entries: [cachedEntry(id)] }));
	try {
		compositor.render(layers);
		const firstTarget = fixture.recording.draws[2].framebuffer;
		const secondTarget = fixture.recording.draws[6].framebuffer;
		fixture.recording.reset();
		compositor.render(layers.slice(0, 1));
		assert.deepEqual(fixture.recording.deletedFramebuffers, [secondTarget]);
		fixture.recording.reset();
		compositor.render(layers.slice(0, 1), { outputWidth: 320, outputHeight: 180 });
		assert.ok(fixture.recording.deletedFramebuffers.includes(firstTarget), 'resizing releases the old cache target');
		const resizedTarget = fixture.recording.draws[2].framebuffer;
		fixture.recording.reset();
		compositor.dispose();
		compositor.dispose();
		assert.equal(fixture.recording.deletedFramebuffers.filter((target) => target === resizedTarget).length, 1);
		assert.equal(new Set(fixture.recording.deletedFramebuffers).size, fixture.recording.deletedFramebuffers.length);
	} finally {
		compositor.dispose();
	}
});

test('fresh exact drawables and conservative playing frames omit the unusable effect cache copy', () => {
	for (const opaque of [true, false]) {
		const fixture = createRecordingFixture();
		const compositor = createVideoPreviewCompositor(fixture.canvas);
		const clip = { ...entry('uncacheable'), effects: [{
			id: 'vignette', type: 'vignette', enabled: true, params: { amount: 0.5 },
		}] };
		if (opaque) clip.video.drawable = {};
		else Object.assign(clip.video, {
			currentTime: 0, paused: false, addEventListener() {}, removeEventListener() {},
		});
		try {
			compositor.render([{ entries: [clip] }]);
			fixture.recording.reset();
			compositor.render([{ entries: [clip] }]);
			assert.equal(fixture.recording.draws.length, 4,
				'uncacheable frames need the source copy, effect, composition and delivery draws');
			assert.equal(fixture.recording.allocations.length, 0, 'scratch targets remain reusable');
		} finally {
			compositor.dispose();
		}
	}
});

test('the compositor rejects malformed layer blend modes before a blend draw', () => {
	const fixture = createRecordingFixture();
	const compositor = createVideoPreviewCompositor(fixture.canvas);
	fixture.recording.reset();

	try {
		assert.throws(
			() => compositor.render([{
				blendMode: 'source-over',
				entries: [entry('clip-invalid-blend')],
			}], { referenceWidth: 1_000, referenceHeight: 500 }),
			/unsupported video preview blend mode/iu,
		);
		assert.equal(
			fixture.recording.draws.some((draw) => isBlendProgram(draw.program)),
			false,
		);
	} finally {
		compositor.dispose();
	}
});

test('the outline shader samples its complete high-DPI radius with a bounded adaptive stride', () => {
	const fixture = createRecordingFixture();
	const compositor = createVideoPreviewCompositor(fixture.canvas);
	try {
		assert.equal(compositor.programs.filter(Boolean).length, 1);
		compositor.draw({}, null, { code: 13 });
		const outlineProgram = compositor.programs[13];
		compositor.draw({}, null, { code: 13 });
		assert.equal(compositor.programs[13], outlineProgram);
		assert.equal(compositor.programs.filter(Boolean).length, 2);
		assert.equal(outlineProgram.shaders[0], compositor.programs[0].shaders[0]);
		assert.equal(outlineProgram.shaders[0], compositor.compositionBlend.program.shaders[0]);
		const source = outlineProgram.shaders.map((shader) => shader.source).join('\n');
		assert.match(source, /float sample_stride = max\(radius \/ 16\.0, 1\.0\)/u);
		assert.match(source, /sample_offset = float\(sample_x\) \* sample_stride/u);
		assert.match(source, /sample_offset = float\(sample_y\) \* sample_stride/u);
	} finally {
		compositor.dispose();
	}
});

function entry(clipId) {
	return {
		clipId,
		video: { readyState: 4, videoWidth: 800, videoHeight: 400 },
		displayWidth: 800,
		displayHeight: 400,
		effects: [],
		opacity: 1,
	};
}

function cachedEntry(clipId) {
	const clip = { ...entry(clipId), effects: [{
		id: `${clipId}-vignette`, type: 'vignette', enabled: true, params: { amount: 0.5 },
	}] };
	Object.assign(clip.video, {
		currentTime: 0, paused: true, addEventListener() {}, removeEventListener() {},
	});
	return clip;
}

function isBlendProgram(program) {
	return program.shaders.some((shader) => shader.source.includes('uniform sampler2D u_backdrop'));
}

function approximatelyEqual(actual, expected) {
	return Array.isArray(actual)
		&& actual.length === expected.length
		&& actual.every((value, index) => Math.abs(value - expected[index]) < 1e-12);
}

test('the composition is cleared to the background the delivery states', () => {
	const fixture = createRecordingFixture();
	const compositor = createVideoPreviewCompositor(fixture.canvas);

	// A `contain` delivery shows this colour in its bars, and the composed-graph
	// path has always painted them with it. The keyed renderer clears the canvas
	// itself, so it had to be told; before that a stated background failed the
	// whole keyed export rather than being delivered.
	fixture.recording.reset();
	compositor.render([], { outputWidth: 640, outputHeight: 360 });
	assert.deepEqual(fixture.recording.clears[0].color, [0, 0, 0, 1], 'black unless a delivery says otherwise');

	fixture.recording.reset();
	compositor.render([], { outputWidth: 640, outputHeight: 360, backgroundColor: '#ff8000' });
	assert.deepEqual(
		fixture.recording.clears[0].color.map((channel) => Math.round(channel * 255)),
		[255, 128, 0, 255],
	);

	fixture.recording.reset();
	compositor.render([], { outputWidth: 640, outputHeight: 360, backgroundColor: '#10203080' });
	assert.deepEqual(
		fixture.recording.clears[0].color.map((channel) => Math.round(channel * 255)),
		[16, 32, 48, 128],
		'an alpha suffix preserves the specified RGB channels too',
	);
});
