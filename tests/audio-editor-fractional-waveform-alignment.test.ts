/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { drawAudacityWaveformChannel } from '../src/common/editor/audacity-waveform-renderer.js';
import { prepareWaveformGpuGeometry } from '../src/common/editor/controller/source/internal/waveform-gpu-geometry.ts';

test('a summary peak occupies the same time column at a clipped fractional viewport edge', () => {
	const peaks = new Float32Array(17);
	peaks[7] = 1;
	const channels = [{ minimum: new Float32Array(17), maximum: peaks, rms: null }];
	const calls: number[] = [];
	const context = { fillRect(x: number, y: number) { if (y < 50) calls.push(x); } };
	const plan = { mode: 'summary' as const, pixelWidth: 4.25, channels };
	const options = { channel: 0, width: 4.25, centerY: 50, maxAmplitude: 40, pixelRatioX: 7 / 4.25 };
	drawAudacityWaveformChannel(context, plan, options);
	assert.deepEqual(calls, [2 / options.pixelRatioX]);
	const gpu = prepareWaveformGpuGeometry(plan, { ...options, pixelRatioY: 1, channelTop: 0, channelHeight: 100,
		halfWave: false, showRms: false });
	assert.deepEqual([gpu[2], gpu[9], gpu[16]], [50, 10, 50]);
});
