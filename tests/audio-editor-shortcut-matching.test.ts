/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeAudioEditorShortcut } from '../src/common/editor/audio-editor-shortcut-normalization.ts';
import { AUDIO_EDITOR_DEFAULT_SHORTCUTS } from '../src/common/editor/preferences.js';
import {
	findShortcutMenuHandler,
	matchAudioEditorShortcut,
	matchesAudioEditorShortcutBinding,
	projectZoomShortcut,
} from '../src/common/editor/ui/workspace-shortcuts.ts';

test('workspace shortcut helpers preserve canonical keyboard behavior', () => {
	assert.equal(projectZoomShortcut({ altKey: false, code: 'NumpadAdd', ctrlKey: true, key: '+', metaKey: false }), 'zoom-in');
	assert.equal(matchAudioEditorShortcut({
		altKey: false,
		code: 'KeyK',
		ctrlKey: true,
		key: 'k',
		metaKey: false,
		shiftKey: true,
	}, { split: ['Ctrl+Shift+K'] }), 'split');
	assert.equal(matchAudioEditorShortcut({
		altKey: false,
		code: 'NumpadEnter',
		ctrlKey: false,
		key: 'Enter',
		metaKey: false,
		shiftKey: false,
	}, { toggle: ['NUMPAD_ENTER'] }), 'toggle');

	const handler = () => undefined;
	assert.deepEqual(findShortcutMenuHandler([{
		id: 'parent',
		items: [{ id: 'split', onClick: handler }],
	}], 'split'), { matched: true, handler });
});

test('workspace shortcut matching recovers Audacity shifted punctuation from browser key codes', () => {
	for (const [key, code, actionId] of [
		['~', 'Backquote', 'track-view-prev-panel'],
		['<', 'Comma', 'cursor-long-jump-left'],
		['>', 'Period', 'cursor-long-jump-right'],
	] as const) {
		assert.equal(matchAudioEditorShortcut({
			altKey: false,
			code,
			ctrlKey: false,
			key,
			metaKey: false,
			shiftKey: true,
		}, AUDIO_EDITOR_DEFAULT_SHORTCUTS), actionId);
	}
});

test('workspace shortcut matching distinguishes Ctrl, Meta, and their exact combination', () => {
	const event = (ctrlKey: boolean, metaKey: boolean) => ({
		altKey: false,
		code: 'KeyK',
		ctrlKey,
		key: 'k',
		metaKey,
		shiftKey: false,
	});
	const shortcuts = {
		primary: ['Ctrl+K'],
		meta: ['Meta+K'],
		combined: ['Ctrl+Meta+K'],
	};
	assert.equal(matchAudioEditorShortcut(event(true, false), shortcuts), 'primary');
	assert.equal(matchAudioEditorShortcut(event(false, true), shortcuts), 'primary');
	assert.equal(matchAudioEditorShortcut(event(true, true), shortcuts), 'combined');
	assert.equal(matchAudioEditorShortcut(event(false, true), { meta: ['Meta+K'] }), 'meta');
	assert.equal(matchAudioEditorShortcut(event(true, false), { meta: ['Meta+K'] }), null);
	assert.equal(matchesAudioEditorShortcutBinding(event(true, false), 'Ctrl+K'), true);
	assert.equal(matchesAudioEditorShortcutBinding(event(false, true), 'Ctrl+K'), true);
	assert.equal(matchesAudioEditorShortcutBinding(event(true, true), 'Ctrl+K'), false);
});

test('repeated keyboard commands reuse parsed immutable bindings without caching editable inputs', () => {
	const key = (key: string, code: string, control = false, shift = false) => ({
		key, code, ctrlKey: control, metaKey: false, altKey: false, shiftKey: shift,
	});
	const unmatched = key('F24', 'F24');
	const open = key('o', 'KeyO', true);
	const shifted = key('<', 'Comma', false, true);
	assert.equal(matchAudioEditorShortcut(unmatched, AUDIO_EDITOR_DEFAULT_SHORTCUTS), null);
	const nativeTrim = String.prototype.trim;
	let bindingParses = 0;
	String.prototype.trim = function() {
		if (this.valueOf().startsWith('Ctrl+')) bindingParses += 1;
		return nativeTrim.call(this);
	};
	try {
		for (let index = 0; index < 20; index++) {
			assert.equal(matchAudioEditorShortcut(open, AUDIO_EDITOR_DEFAULT_SHORTCUTS), 'file-open');
			assert.equal(matchAudioEditorShortcut(shifted, AUDIO_EDITOR_DEFAULT_SHORTCUTS), 'cursor-long-jump-left');
			assert.equal(matchAudioEditorShortcut(unmatched, AUDIO_EDITOR_DEFAULT_SHORTCUTS), null);
		}
	} finally { String.prototype.trim = nativeTrim; }
	assert.equal(bindingParses, 0, 'unchanged editor shortcut preferences do not reparse chords');
	const editable = ['Ctrl+O'];
	const draft = Object.freeze({ 'file-open': editable });
	assert.equal(matchAudioEditorShortcut(open, draft), 'file-open');
	editable[0] = 'Ctrl+P';
	assert.equal(matchAudioEditorShortcut(open, draft), null);
	assert.equal(matchAudioEditorShortcut(key('p', 'KeyP', true), draft), 'file-open');
});

test('every installed Audacity binding round-trips through the browser matcher', () => {
	const browserKeys: Record<string, string> = {
		Space: ' ', Del: 'Delete', Return: 'Enter', NumpadEnter: 'Enter',
		Down: 'ArrowDown', Up: 'ArrowUp', Left: 'ArrowLeft', Right: 'ArrowRight',
	};
	const browserCodes: Record<string, string> = {
		'`': 'Backquote', ',': 'Comma', '.': 'Period', '-': 'Minus', '=': 'Equal',
		'[': 'BracketLeft', ']': 'BracketRight', NumpadEnter: 'NumpadEnter',
	};
	const shiftedKeys: Record<string, string> = { '`': '~', ',': '<', '.': '>' };

	for (const [actionId, bindings] of Object.entries(AUDIO_EDITOR_DEFAULT_SHORTCUTS) as [string, readonly string[]][]) {
		for (const binding of bindings) {
			const parts = normalizeAudioEditorShortcut(binding).split('+');
			const configuredKey = parts.pop() ?? '';
			const modifiers = new Set(parts);
			const key = modifiers.has('Shift')
				? shiftedKeys[configuredKey] ?? browserKeys[configuredKey] ?? configuredKey
				: browserKeys[configuredKey] ?? configuredKey;
			const code = browserCodes[configuredKey]
				?? (/^[A-Z]$/u.test(configuredKey) ? `Key${configuredKey}` : configuredKey);
			assert.equal(matchAudioEditorShortcut({
				altKey: modifiers.has('Alt'),
				code,
				ctrlKey: modifiers.has('Ctrl'),
				key,
				metaKey: modifiers.has('Meta'),
				shiftKey: modifiers.has('Shift'),
			}, AUDIO_EDITOR_DEFAULT_SHORTCUTS), actionId, `${actionId}: ${binding}`);
		}
	}
});
