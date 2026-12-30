/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	AUDACITY_SHORTCUT_BINDINGS_BY_ACTION,
	AUDACITY_SHORTCUT_DISPOSITION,
	AUDACITY_SHORTCUT_PROFILE,
} from '../src/common/editor/audacity-shortcut-profile.ts';
import {
	AUDACITY_ACTION_DEFINITIONS,
	AUDACITY_ACTION_STATUS,
} from '../src/common/editor/audacity-action-inventory.js';
import {
	AUDACITY_ACTION_MANIFEST,
	audacityActionDefinition,
	resolveAudacityActionId,
} from '../src/common/editor/audacity-action-parity.js';
import { productProfile } from '../src/common/products.js';
import { AUDACITY_SHORTCUT_INVENTORY } from '../src/common/editor/audacity-shortcut-inventory.ts';

const profile = new Map(AUDACITY_SHORTCUT_PROFILE.map((entry) => [entry.upstreamActionId, entry]));

test('the Audacity compatibility profile classifies every imported shortcut record', () => {
	assert.deepEqual(
		AUDACITY_SHORTCUT_PROFILE.map(({ upstreamActionId }) => upstreamActionId),
		AUDACITY_SHORTCUT_INVENTORY.map(({ upstreamActionId }) => upstreamActionId),
	);
	for (const entry of AUDACITY_SHORTCUT_PROFILE) {
		assert.ok(Object.values(AUDACITY_SHORTCUT_DISPOSITION).includes(entry.disposition));
	}
});

test('every action mapping resolves to an implemented Soundscaper function', () => {
	const definitions = new Map(AUDACITY_ACTION_DEFINITIONS.map((definition) => [definition.id, definition]));
	for (const entry of AUDACITY_SHORTCUT_PROFILE) {
		if (entry.disposition !== AUDACITY_SHORTCUT_DISPOSITION.ACTION) continue;
		const definition = definitions.get(entry.actionId || '');
		assert.equal(definition?.status, AUDACITY_ACTION_STATUS.IMPLEMENTED, entry.upstreamActionId);
		assert.equal(typeof definition.handler, 'string', entry.upstreamActionId);
	}
});

test('the lean runtime bindings exactly project the reviewed compatibility profile', () => {
	const projected: Record<string, string[]> = {};
	for (const entry of AUDACITY_SHORTCUT_PROFILE) {
		if (entry.disposition !== AUDACITY_SHORTCUT_DISPOSITION.ACTION || !entry.actionId) continue;
		const bindings = projected[entry.actionId] ||= [];
		for (const sequence of entry.sequences) {
			if (!bindings.includes(sequence)) bindings.push(sequence);
		}
	}
	assert.deepEqual(AUDACITY_SHORTCUT_BINDINGS_BY_ACTION, projected);
});

test('Audacity defaults replace the former approximations and preserve alternate sequences', () => {
	for (const [property, expected] of [
		['project-import', 'Ctrl+Shift+I'],
		['split', 'Ctrl+I'],
		['split-tool', 'S'],
	] as const) {
		assert.deepEqual(AUDACITY_SHORTCUT_BINDINGS_BY_ACTION[property], [expected]);
	}
	assert.equal(profile.get('split-tool')?.behavior, 'tap-hold');
	assert.deepEqual(AUDACITY_SHORTCUT_BINDINGS_BY_ACTION.insert, ['Shift+V']);
	assert.equal(Object.hasOwn(AUDACITY_SHORTCUT_BINDINGS_BY_ACTION, 'action://trackedit/paste-insert'), false);
	assert.deepEqual(AUDACITY_SHORTCUT_BINDINGS_BY_ACTION['delete-per-track-ripple'], ['Shift+Del', 'Shift+Backspace']);
	assert.deepEqual(AUDACITY_SHORTCUT_BINDINGS_BY_ACTION['delete-all-tracks-ripple'], ['Ctrl+Del', 'Ctrl+Backspace']);
	for (const [property, expected] of [
		['zoom-in', 'Ctrl+='],
		['zoom-out', 'Ctrl+-'],
		['zoom-to-fit-project', 'Ctrl+F'],
	] as const) {
		assert.deepEqual(AUDACITY_SHORTCUT_BINDINGS_BY_ACTION[property], [expected]);
	}
	assert.deepEqual(AUDACITY_SHORTCUT_BINDINGS_BY_ACTION['action://playback/play'], ['P']);
	assert.deepEqual(AUDACITY_SHORTCUT_BINDINGS_BY_ACTION['action://playback/toggle-play-stop'], ['Space']);
	for (const [property, expected] of [
		['cursor-short-jump-left', ','],
		['cursor-long-jump-left', 'Shift+,'],
		['play-position-decrease', 'Left'],
		['mute-tracks', 'Ctrl+Alt+U'],
		['unmute-tracks', 'Ctrl+Alt+Shift+U'],
		['track-pan-left', 'Alt+Shift+Left'],
		['track-pan-right', 'Alt+Shift+Right'],
		['track-gain-inc', 'Alt+Shift+Up'],
		['track-gain-dec', 'Alt+Shift+Down'],
		['track-mute', 'Shift+U'],
		['track-solo', 'Shift+S'],
		['track-view-item-move-left', 'Ctrl+Left'],
		['track-view-item-move-right', 'Ctrl+Right'],
		['track-view-item-extend-left', 'Shift+Left'],
		['track-view-item-extend-right', 'Shift+Right'],
		['track-view-item-reduce-left', 'Ctrl+Shift+Left'],
		['track-view-item-reduce-right', 'Ctrl+Shift+Right'],
		['track-view-item-move-up', 'Ctrl+Up'],
		['track-view-item-move-down', 'Ctrl+Down'],
		['select-tool', 'F1'],
		['draw-tool', 'F3'],
		['realtime-effect-move-up', 'Alt+Up'],
		['realtime-effect-move-down', 'Alt+Down'],
	] as const) {
		assert.deepEqual(AUDACITY_SHORTCUT_BINDINGS_BY_ACTION[property], [expected]);
	}
	for (const input of ['pitch-up', 'pitch-down'] as const) {
		assert.equal(Object.hasOwn(AUDACITY_SHORTCUT_BINDINGS_BY_ACTION, input), false);
	}
});

test('renamed, contextual, native, and retired records keep explicit dispositions', () => {
	assert.equal(resolveAudacityActionId('action://trackedit/paste-insert'), 'insert');
	assert.equal(audacityActionDefinition('action://trackedit/paste-insert'), AUDACITY_ACTION_MANIFEST.insert);
	assert.equal(profile.get('action://trackedit/paste-insert')?.actionId, 'insert');
	for (const [input, property, expected] of [
		['timer-record', 'actionId', 'set-up-timed-recording'],
		['contrast-analyser', 'actionId', 'contrast-analyzer'],
		['track-view-item-extend-left', 'actionId', 'track-view-item-extend-left'],
		['sel-ext-left', 'actionId', 'track-view-item-extend-left'],
		['sel-ext-right', 'actionId', 'track-view-item-extend-right'],
		['sel-cntr-right', 'actionId', 'track-view-item-reduce-left'],
		['sel-cntr-left', 'actionId', 'track-view-item-reduce-right'],
		['seek-left-long', 'disposition', 'unavailable'],
		['seek-left-short', 'actionId', 'play-position-decrease'],
		['cursor-short-jump-left', 'actionId', 'cursor-short-jump-left'],
		['cursor-long-jump-left', 'actionId', 'cursor-long-jump-left'],
	] as const) {
		assert.equal(profile.get(input)?.[property], expected);
	}
	assert.equal(profile.get('action://record/stop')?.actionId, 'action://playback/toggle-play-stop');
	assert.equal(profile.get('nav-right')?.disposition, AUDACITY_SHORTCUT_DISPOSITION.NATIVE);
	for (const [input, expected] of [
		['select-tool', 'select-tool'],
		['draw-tool', 'draw-tool'],
		['pitch-up', 'realtime-effect-move-up'],
		['realtime-effect-move-up', 'realtime-effect-move-up'],
	] as const) {
		assert.equal(profile.get(input)?.actionId, expected);
	}
	for (const id of [
		'mute-tracks', 'unmute-tracks', 'track-pan-left', 'track-pan-right',
		'track-gain-inc', 'track-gain-dec', 'track-mute', 'track-solo',
	]) {
		assert.equal(profile.get(id)?.actionId, id);
		for (const input of ['soundscaper', 'framescaper'] as const) {
			assert.equal(productProfile(input).shortcuts.disabledCommandIds.includes(id), false);
		}
	}
	assert.equal(profile.get('multi-tool')?.reason, 'unsupported');
});

test('every live Audacity command is mapped or deliberately left to the host platform', () => {
	const unavailable = AUDACITY_SHORTCUT_PROFILE.filter((entry) => (
		entry.sourceStatus === 'live'
		&& entry.disposition === AUDACITY_SHORTCUT_DISPOSITION.UNAVAILABLE
	));
	assert.deepEqual(unavailable.map(({ upstreamActionId, reason }) => ({ upstreamActionId, reason })), [
		{ upstreamActionId: 'quit', reason: 'platform-policy' },
	]);
});
