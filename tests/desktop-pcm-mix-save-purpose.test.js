import assert from 'node:assert/strict';
import test from 'node:test';

import { validateSaveChoice } from '../desktop/validation.js';

test('native PCM mix save selection is a dedicated WAV and AIFF purpose', () => {
	assert.deepEqual(validateSaveChoice({
		purpose: 'audio-pcm-mix',
		suggestedName: 'final-mix',
	}), {
		purpose: 'audio-pcm-mix',
		suggestedName: 'final-mix.wav',
		filters: [{ name: 'WAV and AIFF audio mix', extensions: ['wav', 'aif', 'aiff'] }],
	});
	for (const [input, expected] of [
		['final-mix.aiff', 'final-mix.aiff'],
		['', 'untitled.wav'],
	]) {
		assert.equal(
			validateSaveChoice({ purpose: 'audio-pcm-mix', suggestedName: input }).suggestedName,
			expected,
		);
	}
	assert.throws(
		() => validateSaveChoice({ purpose: 'audio-pcm', suggestedName: 'final-mix' }),
		/unsupported save purpose/iu,
	);
});
