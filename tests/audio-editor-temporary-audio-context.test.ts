/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createAudioBuffer, type AudioBufferLike } from '../src/common/editor/controller/source/source-audio.ts';
import { isUnsupportedNativeAudioBuffer } from '../src/common/editor/source-pcm-contract.ts';
import { restoreTestProperty } from './helpers/test-property-override.ts';

const copy = {
	decodedAudioEmpty: 'Audio is empty.',
	decodedChannelLengthsMismatch: 'PCM planes differ in length.',
	audioBufferUnsupported: 'AudioBuffer is unavailable.',
	audacityProjectTooLong: 'The project is too long.',
};
const allocated = {
	length: 2, numberOfChannels: 1, sampleRate: 48_000,
	getChannelData: () => Float32Array.of(.25, -.5),
};

function installTemporaryContext(
	testContext: TestContext,
	createBuffer: () => AudioBufferLike,
	close: () => Promise<void>,
	property: 'AudioContext' | 'webkitAudioContext' = 'AudioContext',
) {
	class TemporaryContext {
		createBuffer() { return createBuffer(); }
		close() { return close(); }
	}
	for (const name of ['AudioContext', 'webkitAudioContext', 'AudioBuffer'] as const) {
		const previous = Object.getOwnPropertyDescriptor(globalThis, name);
		Object.defineProperty(globalThis, name, { configurable: true, value: name === property ? TemporaryContext : undefined });
		testContext.after(() => {
			restoreTestProperty(globalThis, name, previous);
		});
	}
}

for (const property of ['AudioContext', 'webkitAudioContext'] as const) test(`temporary ${property} closes after unsupported native allocation`, async context => {
	const failure = new DOMException('Native sample width is unsupported.', 'NotSupportedError');
	let closed = 0;
	installTemporaryContext(context, () => { throw failure; }, async () => { closed += 1; }, property);

	await assert.rejects(createAudioBuffer(64, 2, 48_000, null, copy), error => error === failure && isUnsupportedNativeAudioBuffer(error));
	assert.equal(closed, 1);
});

test('a caller-owned audio context remains open after unsupported native allocation', async () => {
	const failure = new DOMException('Native sample width is unsupported.', 'NotSupportedError');
	let closed = 0;
	const context = {
		createBuffer(): AudioBufferLike { throw failure; },
		async close() { closed += 1; },
	};
	await assert.rejects(createAudioBuffer(64, 2, 48_000, context, copy), error => error === failure);
	assert.equal(closed, 0);
});

test('temporary audio context closure errors retain the original native allocation failure', async context => {
	const failure = new DOMException('Native sample width is unsupported.', 'NotSupportedError');
	const cleanup = new Error('Temporary context close failed.');
	let closes = 0;
	installTemporaryContext(context, () => { throw failure; }, async () => { closes += 1; throw cleanup; });

	await assert.rejects(createAudioBuffer(64, 2, 48_000, null, copy), (error: unknown) => {
		assert.ok(error instanceof AggregateError);
		assert.equal(error.cause, failure);
		assert.deepEqual(error.errors, [failure, cleanup]);
		return true;
	});
	assert.equal(closes, 1);
});

test('a close failure after successful temporary allocation is reported once', async context => {
	const failure = new Error('Temporary context close failed.');
	let allocatedCount = 0;
	let closes = 0;
	installTemporaryContext(context, () => { allocatedCount += 1; return allocated; }, async () => { closes += 1; throw failure; });

	await assert.rejects(createAudioBuffer(1, 2, 48_000, null, copy), error => error === failure);
	assert.equal(allocatedCount, 1);
	assert.equal(closes, 1);
});
