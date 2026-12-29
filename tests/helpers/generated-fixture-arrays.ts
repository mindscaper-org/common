/* SPDX-License-Identifier: AGPL-3.0-only */

export function createFixtureArray<Value>(length: number, entry: (index: number) => Value): Value[] {
	return Array.from({ length }, (_, index) => entry(index));
}

export function createFixtureSamples(length: number, sample: (frame: number) => number): Float32Array<ArrayBuffer> {
	return Float32Array.from({ length }, (_, frame) => sample(frame));
}

export function createFixtureBytes(length: number, byte: (index: number) => number): Uint8Array<ArrayBuffer> {
	return Uint8Array.from({ length }, (_, index) => byte(index));
}
