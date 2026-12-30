/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TimeCode, timeCodeFormatOptionsForDomain, type TimeCodeFormat } from
	'../vendor/audacity-design-system/components/src/TimeCode/TimeCode.tsx';

import { timeCodeFrameFormat, timeCodeFrameSeconds, timeCodeLabelledFrameCount } from
	'../vendor/audacity-design-system/components/src/TimeCode/time-code-frames.ts';

function digits(value: number, format: TimeCodeFormat, frameRate = 24) {
	const markup = renderToStaticMarkup(<TimeCode value={value} format={format} frameRate={frameRate} />);
	return [...markup.matchAll(/class="timecode-digit[^"]*"[^>]*>(\d)<\/span>/gu)]
		.map((match) => match[1]).join('');
}

test('time displays offer CDDA timecode and total frames independently of snap', () => {
	const options = timeCodeFormatOptionsForDomain('time');
	for (const input of ['hh:mm:ss+cdda-frames', 'cdda-frames'] as const) {
		assert.ok(options.some(({ format, label }) => format === input && label.includes('75 fps')));
	}
});

test('CDDA displays preserve exact frame boundaries and roll over at 75 frames', () => {
	for (const [input, expected, input2, expected2] of [
		[1, '00000001', 74, '00000074'],
		[75, '00000100', 76, '00000101'],
		[4_501, '00010001', 270_001, '01000001'],
	] as const) {
		assert.equal(digits(input / 75, 'hh:mm:ss+cdda-frames'), expected);
		assert.equal(digits(input2 / 75, 'hh:mm:ss+cdda-frames'), expected2);
	}
	assert.equal(digits(76 / 75, 'cdda-frames'), '000000000076');
	assert.equal(digits(76 / 75 - 1 / 44_100, 'cdda-frames'), '000000000075');
});

test('existing frame displays retain their rate and label configurable frame rates accurately', () => {
	assert.equal(digits(25 / 24, 'hh:mm:ss+frames'), '00000101');
	assert.equal(digits(25 / 24, 'film-frames'), '000000000025');
	const options = timeCodeFormatOptionsForDomain('time', 30);
	assert.equal(options.find(({ format }) => format === 'hh:mm:ss+frames')?.label,
		'hh:mm:ss + frames (30fps)');
	assert.equal(options.find(({ format }) => format === 'cdda-frames')?.label,
		'CDDA frames (75 fps)');
});

test('frame choices are grouped into Video frames and CD frames submenus', () => {
	const options = timeCodeFormatOptionsForDomain('time');
	for (const format of ['hh:mm:ss+frames', 'film-frames', 'hh:mm:ss+ntsc-frames',
		'hh:mm:ss+ntsc-drop-frames', 'ntsc-frames', 'hh:mm:ss+pal-frames', 'pal-frames']) {
		assert.equal(options.find((option) => option.format === format)?.group, 'Video frames');
	}
	for (const input of ['cdda-frames', 'hh:mm:ss+cdda-frames'] as const) {
		assert.equal(options.find(({ format }) => format === input)?.group, 'CD frames');
	}
});

test('PAL, NTSC and NTSC drop-frame clocks count their own frames', () => {
	assert.equal(digits(26 / 25, 'hh:mm:ss+pal-frames'), '00000101');
	assert.equal(digits(26 / 25, 'pal-frames'), '000000000026');
	for (const [input, input2, expected] of [
		[1_800, 'ntsc-frames', '000000001800'],
		[1_800, 'hh:mm:ss+ntsc-frames', '00010000'],
		[1_799, 'hh:mm:ss+ntsc-drop-frames', '00005929'],
		[1_800, 'hh:mm:ss+ntsc-drop-frames', '00010002'],
		[17_982, 'hh:mm:ss+ntsc-drop-frames', '00100000'],
		[107_892, 'hh:mm:ss+ntsc-drop-frames', '01000000'],
	] as const) {
		assert.equal(digits(input * 1_001 / 30_000, input2), expected);
	}
});

test('120 fps timecode exposes the hundreds digit throughout each second', () => {
	assert.equal(digits(0, 'hh:mm:ss+frames', 120), '000000000');
	assert.equal(digits(99 / 120, 'hh:mm:ss+frames', 120), '000000099');
	assert.equal(digits(100 / 120, 'hh:mm:ss+frames', 120), '000000100');
	assert.equal(digits(1, 'hh:mm:ss+frames', 120), '000001000');
});

test('NTSC displays recover a chosen frame rounded to its nearest project sample', () => {
	const frame2Seconds = Math.round(2 * 48_000 * 1_001 / 30_000) / 48_000;
	const markup = renderToStaticMarkup(<TimeCode value={frame2Seconds} format="ntsc-frames" sampleRate={48_000} />);
	assert.match(markup, /class="timecode-digit[^>]*>2<\/span>/u);
});

test('frame edits round-trip at minute, ten-minute and hour boundaries', () => {
	for (const option of timeCodeFormatOptionsForDomain('time')) {
		const format = timeCodeFrameFormat(option.format, 24);
		if (!format) continue;
		for (const count of [0, 1, 29, 30, 74, 75, 1_799, 1_800, 17_982, 107_892]) {
			const labelled = timeCodeLabelledFrameCount(count, format);
			const seconds = Math.floor(labelled / format.nominalRate);
			const units: readonly number[] = format.total ? [Math.floor(count / 1_000), count % 1_000] : [
				Math.floor(seconds / 3_600), Math.floor(seconds / 60) % 60,
				seconds % 60, labelled % format.nominalRate,
			];
			assert.equal(timeCodeFrameSeconds(units, format), count / format.rate, `${option.format}: ${count}`);
		}
	}
	const drop = timeCodeFrameFormat('hh:mm:ss+ntsc-drop-frames', 24);
	assert.ok(drop);
	for (const [input, input2, expected] of [
		[1, 0, 1_800],
		[1, 1, 1_800],
		[10, 0, 17_982],
	] as const) {
		assert.equal(timeCodeFrameSeconds([0, input, 0, input2], drop), expected / drop.rate);
	}
});
