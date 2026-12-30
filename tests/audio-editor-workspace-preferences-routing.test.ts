/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	workspacePreferencesPage,
} from '../src/common/editor/ui/workspace/workspace-preferences-routing.ts';

test('Preferences opens on General the way Audacity does', () => {
	assert.equal(workspacePreferencesPage(undefined), 'general');
	for (const input of ['general', 'nonsense', 'sound-activation', 'media'] as const) {
		assert.equal(workspacePreferencesPage(input), 'general');
	}
});

test('every preference page is reachable on both hosts', () => {
	for (const page of [
		'appearance', 'audio', 'playback-recording', 'editing', 'track-display',
		'workspace', 'shortcuts', 'advanced',
	]) {
		assert.equal(workspacePreferencesPage(page), page);
	}
});

test('preference aliases remain stable', () => {
	for (const [input, expected] of [
		['snap', 'editing'],
		['waveform', 'track-display'],
		['spectrogram', 'track-display'],
		['panels', 'workspace'],
	] as const) {
		assert.equal(workspacePreferencesPage(input), expected);
	}
});
