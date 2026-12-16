/* SPDX-License-Identifier: AGPL-3.0-only */

import type { ButtonColorStates, ClipColorStates, ThemeTokens } from '../../../../../vendor/audacity-design-system/tokens/src/tokens.v2.ts';
import { mixOpaqueHexColors as mix } from '../theme-contrast.ts';

// Reference: Audacity 4.0.2, src/app/configs/high_contrast_{white,black}.cfg.
// Both variants share the clip colors and selected clip colors.
const clipColors = {
	blue: ['#66a3ff', '#b0d4ff'],
	violet: ['#9996fc', '#d2d0ff'],
	magenta: ['#da8ccc', '#ffe7ff'],
	red: ['#f08080', '#ffdce6'],
	orange: ['#ff9e65', '#ffd0a8'],
	yellow: ['#e8c050', '#ffffb8'],
	green: ['#74be59', '#b0ffc2'],
	teal: ['#34b494', '#5efff7'],
	cyan: ['#48becf', '#7cffff'],
} as const;

export function createHighContrastTheme(base: ThemeTokens, dark: boolean): ThemeTokens {
	const surface = dark ? '#000000' : '#ffffff';
	const stroke = dark ? '#ffffff' : '#000000';
	const text = dark ? '#fffd00' : '#220078';
	const accent = dark ? '#2e4ce5' : '#00d87d';
	const selectedTrack = dark ? '#3d2a00' : '#ffe8b8';
	const hover = mix(surface, stroke, 0.1);
	const pressed = mix(surface, stroke, 0.18);
	const selection = mix(surface, accent, 0.25);
	const disabled = mix(surface, text, 0.45);
	const grid = mix(surface, stroke, 0.08);
	const loop = dark ? '#5d6ca5' : '#a0a9dc';
	const inactiveLoop = dark ? '#4b535b' : '#d0d0d7';
	const play = '#18a999';
	const record = '#ef476f';
	const button: ButtonColorStates = { idle: surface, hover, active: pressed, disabled: surface };
	const primary = { idle: mix(surface, accent, 0.7), hover: mix(surface, accent, 0.5), active: accent, disabled: surface };
	const thumb = { idle: text, hover: stroke, drag: stroke, disabled };
	const tableRow = { idle: surface, hover, selected: selection, text, border: stroke };
	const clips = { ...base.audio.clip, border: { normal: '#000000', selected: text, envelope: '#b7ff01' } };
	for (const id of Object.keys(clipColors) as (keyof typeof clipColors)[]) {
		const [header, selected] = clipColors[id];
		clips[id] = colorfulClip(header, selected);
	}
	clips.classic = {
		...clips.classic, header: '#d0d6f2', headerHover: '#b0b6d8', body: '#f0f3ff',
		headerSelected: '#d0d6f2', headerSelectedHover: '#b0b6d8',
		timeSelectionHeader: '#d0d6f2', timeSelectionBody: '#aac3f2',
	};

	return {
		...base,
		background: {
			surface: { default: surface, elevated: surface, subtle: surface, inset: surface, hover },
			dialog: { header: surface, body: surface, footer: surface },
			canvas: {
				default: surface,
				track: { idle: 'transparent', hover: `${stroke}1a`, selected: `${stroke}2e` },
				grid: { major: grid, minor: grid },
			},
			control: {
				button: { primary, secondary: button, ghost: { ...button, idle: 'transparent', disabled: 'transparent' } },
				input: { idle: surface, hover, focus: surface, disabled: surface, error: surface },
				checkbox: { idle: surface, hover, pressed, checked: selection, checkedHover: hover, disabled: surface },
				radio: { idle: surface, hover, pressed, selected: accent, selectedHover: accent, disabled: surface },
				toggle: {
					off: { idle: surface, hover, disabled: surface },
					on: { idle: primary.idle, hover: primary.hover, disabled: surface },
				},
				slider: { track: stroke, thumb, handle: { background: surface, border: text } },
				fader: { track: stroke, thumb },
				panKnob: { face: surface, border: text, gauge: stroke },
				scrollbar: { track: surface, thumb: { idle: mix(surface, stroke, 0.55), hover: stroke, pressed: stroke } },
				timecode: { idle: surface, hover, active: selection },
				meter: { background: surface, fill: '#50df46', peak: record, rms: '#00000066' },
			},
			menu: { background: surface, item: { idle: surface, hover, pressed, active: selection }, separator: stroke },
			table: {
				background: surface,
				header: { background: surface, text, border: stroke },
				row: { ...tableRow, alternate: surface },
				cell: { ...tableRow, textSecondary: text },
			},
			tab: { idle: surface, hover, selected: selection, selectedBorder: text },
			trackHeader: { idle: surface, hover: surface, selected: selectedTrack, parent: surface, addButton: button },
			panel: { ruler: surface, timeline: surface },
			toolbar: surface,
			toast: surface,
		},
		foreground: {
			text: {
				...base.foreground.text, primary: text, secondary: text, tertiary: text, disabled, inverse: text,
				link: stroke, linkHover: text, contrastPrimary: text, contrastSecondary: text,
			},
			icon: { ...base.foreground.icon, primary: text, secondary: text, disabled, inverse: text },
		},
		border: {
			...base.border,
			default: stroke, subtle: stroke, emphasis: stroke, divider: stroke, onElevated: stroke, onSurface: stroke,
			focus: text,
			input: { idle: stroke, hover: stroke, focus: text, disabled, error: record },
			control: { radio: text, checkbox: stroke },
		},
		accent: { ...base.accent, primary: accent },
		audio: {
			...base.audio,
			clip: clips,
			envelope: { ...base.audio.envelope, line: '#b7ff01', point: '#b7ff01', pointCenter: '#ffffff' },
			timeline: {
				background: surface, text, tickMajor: text, tickMinor: text,
				playhead: text, playheadShadow: surface,
				loopRegionFill: mix(surface, loop, 0.6), loopRegionBorder: stroke,
				loopRegionFillInactive: mix(surface, inactiveLoop, 0.6), loopRegionBorderInactive: stroke,
			},
			selection: { ...base.audio.selection, time: selection, timeUnselected: pressed, timeBorder: text },
			label: {
				background: surface, backgroundSelected: selection, backgroundHover: hover, text,
				stalk: stroke, stalkSelected: text, stalkHover: stroke,
				ear: stroke, earSelected: text, earHover: stroke,
			},
			transport: { play, record, stop: text },
			pianoRoll: { ...base.audio.pianoRoll, background: surface, toolbar: surface, clipBoundary: stroke },
		},
		overlay: { ...base.overlay, tooltip: surface, tooltipText: text },
		stroke: { ruler: { primary: text, secondary: text }, grid: { measure: stroke, major: grid, minor: grid } },
	};
}

function colorfulClip(header: string, selected: string): ClipColorStates {
	// Audacity keeps colorful clip headers in High Contrast. Keep the waveform
	// dark against those light clip bodies in both modes.
	const body = mix('#ffffff', header, 0.8);
	const waveform = mix(body, '#000000', 0.8);
	const selectedWaveform = mix(selected, '#000000', 0.8);
	return {
		header, headerHover: mix('#ffffff', header, 0.8),
		headerSelected: mix('#ffffff', header, 0.3), headerSelectedHover: mix('#ffffff', header, 0.2),
		body, waveform, waveformSelected: selectedWaveform,
		waveformRms: mix(waveform, '#ffffff', 0.25),
		waveformRmsSelected: mix(selectedWaveform, '#ffffff', 0.25),
		timeSelectionBody: selected, timeSelectionHeader: selected,
		timeSelectionWaveform: selectedWaveform, timeSelectionWaveformRms: mix(selectedWaveform, '#ffffff', 0.25),
	};
}
