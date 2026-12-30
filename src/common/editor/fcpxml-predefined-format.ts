/* SPDX-License-Identifier: AGPL-3.0-only */

import type { Rational } from './timeline-time.ts';
import { VIDEO_SOURCE_MAXIMUM_CODED_DIMENSION } from './video-source-characteristics.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

const PROGRESSIVE_RATES: ReadonlyMap<string, Rational> = new Map([
	['2398', { num: 24_000, den: 1_001 }], ['24', { num: 24, den: 1 }], ['25', { num: 25, den: 1 }],
	['2997', { num: 30_000, den: 1_001 }], ['30', { num: 30, den: 1 }], ['50', { num: 50, den: 1 }],
	['5994', { num: 60_000, den: 1_001 }], ['60', { num: 60, den: 1 }],
]);

interface FcpxmlPredefinedFormat {
	readonly rate: Rational;
	readonly width?: number;
	readonly height?: number;
}

/** Apple’s predefined interlaced names specify field cadence. */
export function fcpxmlPredefinedFormat(name: string | undefined): FcpxmlPredefinedFormat | undefined {
	const match = /^FFVideoFormat(?:DV)?(?:(720|1080)|(\d+)x(\d+))([pi])(\d+)(?:_16x9)?$/u.exec(name ?? '');
	if (!match) return undefined;
	const [, shortHeight, codedWidth, codedHeight, scan, code] = match;
	const frameCode = scan === 'p' ? code! : code === '50' ? '25' : code === '5994' ? '2997' : '';
	const rate = PROGRESSIVE_RATES.get(frameCode);
	if (!rate) return undefined;
	const width = shortHeight === '720' ? 1280 : shortHeight === '1080' ? 1920 : Number(codedWidth);
	const height = Number(shortHeight ?? codedHeight);
	const validRaster = [width, height].every(value => isSafeIntegerInRange(value, 1) && value <= VIDEO_SOURCE_MAXIMUM_CODED_DIMENSION);
	return { rate: Object.freeze({ ...rate }), ...(!!validRaster && { width, height }) };
}
