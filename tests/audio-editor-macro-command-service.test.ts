/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';

import {
	createMacroCommandService,
	isRunnableMacroCommand,
	type MacroCommandProject,
	type MacroCommandSelection,
} from '../src/common/editor/controller/effects/internal/macro/macro-command-service.ts';
import {
	createMacroCommandStep,
	macroCommandStepCommands,
} from '../src/common/editor/macro-command-steps.ts';

const SAMPLE_RATE = 100;
const PROJECT_END = 1_000;

test('a bare asynchronous command returns its editor action completion', async () => {
	const mixed = Promise.resolve('mixed');
	const service = createMacroCommandService({
		getActions: () => ({ track: { mixAndRender: () => mixed } }),
		getProject: () => ({ tracks: [] }),
		projectSampleRate: () => SAMPLE_RATE,
		timelineDurationFrames: () => PROJECT_END,
		setExactSelection: () => undefined,
	});
	assert.equal(service.runMacroCommand(createMacroCommandStep('MixAndRender')), mixed);
	assert.equal(await mixed, 'mixed');
});

function createHarness(selection: MacroCommandSelection = { startFrame: 200, endFrame: 400 }) {
	const applied: Array<[number, number, Record<string, unknown>]> = [];
	const ran: string[] = [];
	let project: MacroCommandProject = {
		tracks: [{ id: 'track-a' }, { id: 'track-b' }, { id: 'track-c' }, { id: 'track-d' }],
		selection,
	};
	const service = createMacroCommandService({
		getActions: () => ({
			edit: { cut: () => { ran.push('edit.cut'); } },
			timeline: { selectAll: () => { ran.push('timeline.selectAll'); } },
			track: { addMono: () => { ran.push('track.addMono'); project = { ...project, tracks: [...project.tracks, { id: 'created' }] }; return 'created'; } },
		}),
		getProject: () => project,
		projectSampleRate: () => SAMPLE_RATE,
		timelineDurationFrames: () => PROJECT_END,
		setExactSelection: (startFrame, endFrame, details = {}) => {
			applied.push([startFrame, endFrame, details as Record<string, unknown>]);
			return project;
		},
	});
	return {
		applied,
		ran,
		run: (command: string, params?: Record<string, unknown>) => service.runMacroCommand(
			createMacroCommandStep(command, { id: 'step', params }),
		),
	};
}

test('the Audacity 4.1 Select step applies signed end offsets and one-based tracks', () => {
	const harness = createHarness();
	harness.run('Audacity41Step', { step: { custom: 'trackedit/select', data: {
		time: 'Range', relativeTo: 'ProjectEnd', start: -1.5, end: 0, tracks: 'Range', firstTrack: 2, trackCount: 2, mode: 'Set',
	} } });
	assert.deepEqual(harness.applied[0], [850, 1000, { trackIds: ['track-b', 'track-c'] }]);
});

test('Audacity 4.1 audio export passes the native encoding and name to the normal save flow', async () => {
	const requests: object[] = [];
	const service = createMacroCommandService({
		getActions: () => ({ export: { start: (settings: object) => { requests.push(settings); return { fileName: 'Session-mix.flac' }; } } }),
		getProject: () => ({ tracks: [], title: 'Session' }), projectSampleRate: () => 48000,
		timelineDurationFrames: () => PROJECT_END, setExactSelection: () => undefined,
	});
	await service.runMacroCommand(createMacroCommandStep('Audacity41Step', { params: { step: {
		custom: 'importexport/export/audio', data: { format: 'flac', bitDepth: '24', level: '8', channels: 'Stereo',
			sampleRate: '44100', folder: '/some/audacity/directory', fileName: '{ProjectName}-mix' },
	} } }));
	assert.deepEqual(requests, [{ format: 'flac', mode: 'mix', range: 'project', outputFileName: 'Session-mix',
		saveToFile: true, channelMapping: 'stereo', sampleRate: 44100, bitDepth: 24, compressionLevel: 8 }]);
});

test('native Audacity Tone invokes the editor generator with its saved duration', async () => {
	const requests: unknown[] = [];
	const service = createMacroCommandService({
		getActions: () => ({ generators: { generate: (type: string, settings: Record<string, unknown>) => {
			const { signal, ...parameters } = settings;
			assert.ok(signal instanceof AbortSignal);
			requests.push([type, parameters]);
			return 'generated-clip';
		} } }), getProject: () => ({ tracks: [] }), projectSampleRate: () => 48000,
		timelineDurationFrames: () => PROJECT_END, setExactSelection: () => undefined,
	});
	await service.runMacroCommand(createMacroCommandStep('Audacity41Step', { params: { step: {
		command: 'command://effects/apply/Effect_Audacity_Audacity_Tone_Built-in%20Effect%3A%20Tone',
		params: { Frequency: '720', Amplitude: '0.5', Waveform: 'Triangle', LastUsedDuration: '0.25' },
	} } }));
	assert.deepEqual(requests, [['tone', { durationSeconds: 0.25, waveform: 'triangle', amplitude: 0.5, frequency: 720 }]]);
});

test('Audacity device channels, track indexes and time ranges use native parameter names', async () => {
	const events: unknown[] = [];
	const service = createMacroCommandService({
		getActions: () => ({
			audioDevices: { setPreferredInputChannelCount: (count: number) => { events.push(count); } },
			timeline: { selectTrack: (id: string) => { events.push(id); } },
			transport: { seek: (frame: number) => { events.push(frame); } },
		}),
		getProject: () => ({ tracks: [{ id: 'a' }, { id: 'b' }] }),
		projectSampleRate: () => 48000, timelineDurationFrames: () => 192000,
		setExactSelection: (start, end) => { events.push([start, end]); },
	});
	const run = async (command: string, params: Record<string, unknown>) => {
		const step = { command: `command://${command}`, params };
		assert.ok(await service.validateNativeStep(step));
		await service.runMacroCommand(createMacroCommandStep('Audacity41Step', { params: { step } }));
	};
	await run('playback/change-input-channels', { 'input-channels_index': 2 });
	await run('trackedit/select-track', { trackIndex: 1 });
	await run('trackedit/set-selection', { start: 0.25, end: 1.5 });
	await run('playback/seek', { seekTime: 1.25, triggerPlay: false });
	assert.deepEqual(events, [2, 'b', [12000, 72000], 60000]);
	assert.equal(await service.validateNativeStep({ command: 'command://playback/change-input-channels', params: { 'input-channels_index': 6 } }), false);
});

test('a bundled Audacity Nyquist ID uses installed source and normalizes its saved controls', async () => {
	const command = `command://effects/apply/${encodeURIComponent('Effect_Nyquist_David R.Sky_Pluck_/audacity/plug-ins/pluck.ny')}`;
	const step = { command, params: { PITCH: '72', FADE: 'Gradual', DUR: '0.125' } };
	const requests: Record<string, unknown>[] = [];
	const service = createMacroCommandService({
		getActions: () => ({ nyquist: { evaluate: (request: Record<string, unknown>) => {
			requests.push(request);
			return { type: 'audio' };
		} } }),
		getProject: () => ({ tracks: [] }), projectSampleRate: () => 48000, timelineDurationFrames: () => 192000,
		setExactSelection: () => undefined,
	});
	assert.equal(await service.validateNativeStep({ ...step, params: { PITCH: '999' } }), false);
	assert.equal(await service.validateNativeStep(step), true);
	await service.runMacroCommand(createMacroCommandStep('Audacity41Step', { params: { step } }));
	assert.equal(requests[0]?.role, 'generate');
	assert.match(String(requests[0]?.source), /\$nyquist plug-in/u);
	assert.deepEqual({ ...requests[0]?.controls as object }, { PITCH: 72, FADE: 1, DUR: 0.125 });
});

test('opening a file in a macro checks the chosen basename before opening the Audacity project', async () => {
	let chosen = new File(['wrong'], 'other.aup4');
	const opened: File[] = [];
	const service = createMacroCommandService({
		getActions: () => ({ project: { openAudacityProject: (file: File) => { opened.push(file); return { id: 'opened' }; } } }),
		fileService: createAudioEditorFileService({ scope: { showOpenFilePicker: async () => [{ getFile: async () => chosen }] }, bridge: null }),
		getProject: () => ({ id: 'before', tracks: [] }), projectSampleRate: () => 48000, timelineDurationFrames: () => 192000,
		setExactSelection: () => undefined,
	});
	const step = { command: 'command://project/open-file', params: { file: 'C:\\Inputs\\Interview.aup4' } };
	const run = () => Promise.resolve(service.runMacroCommand(createMacroCommandStep('Audacity41Step', { params: { step } })));
	assert.equal(await service.validateNativeStep(step), true);
	await assert.rejects(run, /requires the file “Interview.aup4”/u);
	assert.deepEqual(opened, []);
	chosen = new File(['project'], 'Interview.aup4');
	await run();
	assert.deepEqual(opened, [chosen]);
});

test('native track level and pan apply to all selected audio tracks in document order', async () => {
	const commands: unknown[] = [];
	const service = createMacroCommandService({
		getActions: () => ({ edit: { commit: (command: unknown) => { commands.push(command); } } }),
		getProject: () => ({ tracks: [{ id: 'a', type: 'audio' }, { id: 'b', type: 'audio' }, { id: 'c', type: 'label' }],
			selection: { startFrame: 0, endFrame: 0, trackIds: ['b', 'c', 'a'] } }),
		projectSampleRate: () => 48000, timelineDurationFrames: () => 192000, setExactSelection: () => undefined,
	});
	for (const [command, params] of [['set-selected-tracks-volume', { volume: 0 }], ['set-selected-tracks-pan', { pan: -37 }]] as const) {
		await service.runMacroCommand(createMacroCommandStep('Audacity41Step', { params: { step: { command: `command://playback/${command}`, params } } }));
	}
	assert.deepEqual(commands, [{ type: 'batch', commands: ['a', 'b'].map(trackId => ({ type: 'track/update', trackId, changes: { gain: 1 } })) },
		{ type: 'batch', commands: ['a', 'b'].map(trackId => ({ type: 'track/update', trackId, changes: { pan: -0.37 } })) }]);
});

test('RelativeTo places each edge exactly where Audacity places it', () => {
	// The arithmetic is deliberately asymmetric upstream, and each branch measures
	// from a different thing. Seconds convert at the project rate.
	const cases: Array<[string | undefined, [number, number]]> = [
		[undefined, [100, 300]],
		['project-start', [100, 300]],
		['project', [100, PROJECT_END + 300]],
		['project-end', [PROJECT_END - 100, PROJECT_END - 300]],
		['selection-start', [300, 500]],
		['selection', [300, 700]],
		['selection-end', [300, 100]],
	];
	for (const [relativeTo, expected] of cases) {
		const harness = createHarness();
		harness.run('SelectTime', { start: 1, end: 3, ...(relativeTo ? { relativeTo } : {}) });
		assert.deepEqual(
			[harness.applied[0]?.[0], harness.applied[0]?.[1]],
			expected,
			`RelativeTo ${String(relativeTo)}`,
		);
		assert.deepEqual(harness.applied[0]?.[2], { trackIds: [] },
			'a time command leaves the track selection where it is');
	}
});

test('a time command with neither edge leaves the selection where it is', () => {
	// Upstream returns before touching anything, so a Select that only names
	// tracks does not silently collapse the range to nothing.
	const harness = createHarness();
	harness.run('Select', { track: 1, trackCount: 2 });
	assert.deepEqual(harness.applied[0]?.slice(0, 2), [200, 400]);
	assert.deepEqual(harness.applied[0]?.[2], { trackIds: ['track-b', 'track-c'] });
});

test('a track range is set, widened, or taken back out', () => {
	for (const [mode, expected] of [
		['set', ['track-b', 'track-c']],
		['add', ['track-a', 'track-b', 'track-c']],
		['remove', ['track-a']],
	] as const) {
		const harness = createHarness({ startFrame: 200, endFrame: 400, trackIds: ['track-a', 'track-b'] });
		harness.run('SelectTracks', { track: 1, trackCount: 2, mode });
		assert.deepEqual(harness.applied[0]?.[2], { trackIds: expected }, `mode ${mode}`);
	}
	// Absent parameters take Audacity's own defaults: the first track, one track,
	// and a replacing selection.
	const harness = createHarness({ startFrame: 0, endFrame: 0, trackIds: ['track-d'] });
	harness.run('SelectTracks', { mode: 'set' });
	assert.deepEqual(harness.applied[0]?.[2], { trackIds: ['track-a'] });
});

test('a frequency range keeps the edge it was not given', () => {
	const harness = createHarness({
		startFrame: 0, endFrame: 10, frequencyRange: { minimumFrequency: 100, maximumFrequency: 8_000 },
	});
	harness.run('SelectFrequencies', { low: 200 });
	assert.deepEqual(harness.applied[0]?.[2],
		{ trackIds: [], frequencyRange: { minimumFrequency: 200, maximumFrequency: 8_000 } });

	const fresh = createHarness({ startFrame: 0, endFrame: 10 });
	fresh.run('SelectFrequencies', { high: 4_000 });
	assert.deepEqual(fresh.applied[0]?.[2], { trackIds: [], frequencyRange: { minimumFrequency: 0, maximumFrequency: 4_000 } });
});

test('a frequency-only command retains the header-selected clip target', () => {
	const harness = createHarness({
		startFrame: 0, endFrame: 0, trackIds: ['track-a'], clipIds: ['clip-a'],
	});
	harness.run('SelectFrequencies', { low: 100, high: 1_000 });
	assert.deepEqual(harness.applied[0]?.[2], {
		trackIds: ['track-a'], clipIds: ['clip-a'],
		frequencyRange: { minimumFrequency: 100, maximumFrequency: 1_000 },
	});
});

test('a time-only command retains the existing spectral selection', () => {
	const frequencyRange = { minimumFrequency: 100, maximumFrequency: 1_000 };
	const harness = createHarness({ startFrame: 0, endFrame: 10, frequencyRange });
	harness.run('SelectTime', { start: 1, end: 3 });
	assert.deepEqual(harness.applied[0]?.[2], { trackIds: [], frequencyRange });
});

test('Select applies time, frequency and track parameters together', () => {
	const harness = createHarness({ startFrame: 0, endFrame: 0, trackIds: [] });
	harness.run('Select', { start: 1, end: 2, high: 5_000, low: 50, track: 2, trackCount: 1 });
	assert.deepEqual(harness.applied[0], [100, 200, {
		trackIds: ['track-c'],
		frequencyRange: { minimumFrequency: 50, maximumFrequency: 5_000 },
	}]);
});

test('a bare command runs the editor action it names', () => {
	// Bare commands name a path into the editor's own action tree rather than
	// into the action manifest, which also describes a tier that only asks the
	// interface to open a dialog.
	const harness = createHarness();
	harness.run('SelectAll');
	harness.run('Cut');
	harness.run('NewMonoTrack');
	assert.deepEqual(harness.ran, ['timeline.selectAll', 'edit.cut', 'track.addMono']);
	assert.deepEqual(harness.applied, [[200, 400, { trackIds: ['created'], clipIds: [], frequencyRange: null }]],
		'native creation selects only its returned track while ordinary bare actions delegate unchanged');
});

test('a command whose action is gone says so rather than doing nothing', () => {
	// A step that quietly did nothing is how a macro produces a plausible-looking
	// wrong result.
	const service = createMacroCommandService({
		getActions: () => ({ edit: {} }),
		getProject: () => ({ tracks: [], selection: null }),
		projectSampleRate: () => 100,
		timelineDurationFrames: () => 0,
		setExactSelection: () => undefined,
	});
	assert.throws(
		() => service.runMacroCommand(createMacroCommandStep('Cut', { id: 'a' })),
		/The macro command Cut has no editor action \(edit\.cut\)/u,
	);
});

test('the macro command vocabulary is both tiers', () => {
	assert.equal(isRunnableMacroCommand('Select'), true);
	assert.equal(isRunnableMacroCommand('SelectAll'), true);
	assert.equal(isRunnableMacroCommand('Undo'), false, 'undo would fight the macro\'s own transaction');
	assert.equal(isRunnableMacroCommand('ExportWav'), false);
	for (const command of macroCommandStepCommands()) {
		assert.equal(isRunnableMacroCommand(command), true, `${command} must be runnable`);
	}
});
