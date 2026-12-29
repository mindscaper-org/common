/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { applyEditorCommand } from '../src/common/editor/commands.js';
import {
	createAddSignatureEventCommand,
	createAddTempoEventCommand,
	createRemoveSignatureEventCommand,
	createRemoveTempoEventCommand,
	createSetTempoMapModeCommand,
	createUpdateSignatureEventCommand,
	createUpdateTempoEventCommand,
} from '../src/common/editor/commands/factories.ts';
import type { AudioEditorCommand } from '../src/common/editor/commands/protocol.ts';
import { createTempoSignatureRuntimeHandlers } from '../src/common/editor/commands/tempo-signature-runtime.ts';
import { beatToSampleFrame, type HoldTempoMap } from '../src/common/editor/timeline-time.ts';
import {
	createEditorHistory,
	executeEditorCommand,
	undoEditorCommand,
} from '../src/common/editor/history.js';
import {
	createAudioClip,
	createAudioSource,
	createAudioTrack,
	createLabel,
	createLabelTrack,
} from '../src/common/editor/project-media-factory.ts';
import {
	createCurrentAudioEditorProject,
	type AudioEditorProjectCurrent,
} from '../src/common/editor/project-current.ts';
import { resolveRuntimeProjectProjection } from '../src/common/editor/runtime-clip-projection.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const CREATED_AT = '2026-08-09T14:00:00.000Z';
const EDITED_AT = '2026-08-09T14:01:00.000Z';
const UNDONE_AT = '2026-08-09T14:02:00.000Z';

test('tempo and signature factories preserve caller-owned stable IDs and exact coordinates', () => {
	const commands = [
		createSetTempoMapModeCommand('sampleLocked'),
		createAddTempoEventCommand({ id: 'tempo-2', samplePosition: 96_000, bpm: { num: 90, den: 1 } }),
		createUpdateTempoEventCommand('tempo-2', { bpm: { num: 180, den: 2 } }),
		createRemoveTempoEventCommand('tempo-2'),
		createAddSignatureEventCommand({ id: 'signature-2', bar: 8, numerator: 7, denominator: 8 }),
		createUpdateSignatureEventCommand('signature-2', { bar: 4 }),
		createRemoveSignatureEventCommand('signature-2'),
	] satisfies readonly AudioEditorCommand[];

	assert.deepEqual(commands.map(({ type }) => type), [
		'tempo-map/mode-set',
		'tempo-event/add',
		'tempo-event/update',
		'tempo-event/remove',
		'signature-event/add',
		'signature-event/update',
		'signature-event/remove',
	]);
	assert.deepEqual(commands[1], {
		type: 'tempo-event/add',
		event: { id: 'tempo-2', samplePosition: 96_000, bpm: { num: 90, den: 1 } },
	});
	assert.throws(() => createUpdateTempoEventCommand('', { bpm: { num: 90, den: 1 } }), /tempo event ID/u);
	assert.throws(() => createRemoveSignatureEventCommand(' '), /signature event ID/u);
});

test('musical tempo CRUD is stable-ID based, ordered, hold-only, and exact-rational', () => {
	let project = createCurrentAudioEditorProject({ id: 'musical-crud', now: CREATED_AT });
	project = apply(project, createAddTempoEventCommand({
		id: 'tempo-outro', beat: { num: 8, den: 1 }, bpm: { num: 90, den: 1 },
	}));
	project = apply(project, createAddTempoEventCommand({
		id: 'tempo-middle', beat: { num: 8, den: 2 }, bpm: { num: 225, den: 2 },
	}));

	assert.deepEqual(tempoEvents(project), [
		{ id: 'tempo-1', beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 } },
		{ id: 'tempo-middle', beat: { num: 4, den: 1 }, bpm: { num: 225, den: 2 } },
		{ id: 'tempo-outro', beat: { num: 8, den: 1 }, bpm: { num: 90, den: 1 } },
	]);

	project = apply(project, createUpdateTempoEventCommand('tempo-outro', {
		beat: { num: 6, den: 1 }, bpm: { num: 75, den: 1 },
	}));
	assert.deepEqual(tempoEvents(project).map(({ id }) => id), ['tempo-1', 'tempo-middle', 'tempo-outro']);
	assert.deepEqual(tempoEvents(project)[2], {
		id: 'tempo-outro', beat: { num: 6, den: 1 }, bpm: { num: 75, den: 1 },
	});

	assert.throws(() => apply(project, createAddTempoEventCommand({
		id: 'tempo-middle', beat: { num: 10, den: 1 }, bpm: { num: 90, den: 1 },
	})), /tempo event ID.*already exists/u);
	assert.throws(() => apply(project, createAddTempoEventCommand({
		id: 'tempo-duplicate-beat', beat: { num: 4, den: 1 }, bpm: { num: 90, den: 1 },
	})), /tempo event beat.*already exists/u);
	assert.throws(() => apply(project, {
		type: 'tempo-event/add',
		event: { id: 'tempo-float', beat: 10, bpm: { num: 90, den: 1 } },
	} as unknown as AudioEditorCommand), /exact rational/u);
	assert.throws(() => apply(project, {
		type: 'tempo-event/add',
		event: {
			id: 'tempo-ramp', beat: { num: 10, den: 1 }, bpm: { num: 90, den: 1 }, curve: 'linear',
		},
	} as unknown as AudioEditorCommand), /unsupported field.*curve/u);
	assert.throws(() => apply(project, createUpdateTempoEventCommand('tempo-outro', {
		beat: { num: 4, den: 1 },
	})), /tempo event beat.*already exists/u);
	assert.throws(() => apply(project, createUpdateTempoEventCommand('tempo-1', {
		bpm: { num: 1, den: 2 },
	})), /root tempo event.*1 BPM/iu);
	assert.throws(() => apply(project, createRemoveTempoEventCommand('tempo-1')), /beat zero.*cannot be removed/u);

	project = apply(project, createRemoveTempoEventCommand('tempo-middle'));
	assert.deepEqual(tempoEvents(project).map(({ id }) => id), ['tempo-1', 'tempo-outro']);
});

test('locking a dense musical map reads each held boundary once', () => {
	const events = createFixtureArray(128, (index) => ({
		id: `tempo-${index}`, beat: { num: index, den: 13 }, bpm: { num: 279, den: 2 },
	}));
	const map: HoldTempoMap = { mode: 'musical', events };
	const normalizedMap = createCurrentAudioEditorProject({ now: CREATED_AT, tempoMap: map }).tempoMap;
	const expected = normalizedMap.events.map(({ beat }) => beatToSampleFrame(beat, normalizedMap, 48_000));
	let reads = 0;
	const tempoMap = { mode: 'musical', events: events.map(event => ({
		...event,
		get beat() { reads++; return event.beat; },
	})) };
	const signatureMap = { events: [{ id: 'signature-1', bar: 0, numerator: 4, denominator: 4 }] };
	createTempoSignatureRuntimeHandlers()['tempo-map/mode-set'](
		{ sampleRate: 48_000, tempoMap, signatureMap },
		createSetTempoMapModeCommand('sampleLocked'),
	);
	assert.equal(reads, events.length * 2);
	const project = createCurrentAudioEditorProject({ now: CREATED_AT, tempoMap: map });
	const locked = apply(project, createSetTempoMapModeCommand('sampleLocked'));
	assert.deepEqual(locked.tempoMap.events.map(({ samplePosition }) => samplePosition), expected);
	const overlapping = createCurrentAudioEditorProject({
		now: CREATED_AT, tempoMap: { mode: 'musical', events: [
			events[0]!, { ...events[1]!, beat: { num: 1, den: 480_000 } },
		] },
	});
	assert.throws(() => apply(overlapping, createSetTempoMapModeCommand('sampleLocked')), /positions must increase/u);
});

test('sample-locked reconciliation validates the sample in the beat derivation pass', () => {
	let reads = 0;
	const tempoMap = { mode: 'sampleLocked', events: createFixtureArray(64, (index) => ({
		id: `tempo-${index}`, beat: { num: index, den: 1 }, bpm: { num: 120, den: 1 },
		get samplePosition() {
			if (index > 0) reads++;
			return index * 24_000;
		},
	})) };
	const signatureMap = { events: [{ id: 'signature-1', bar: 0, numerator: 4, denominator: 4 }] };
	const project = { sampleRate: 48_000, tempo: { bpm: 120, timeSignature: { numerator: 4, denominator: 4 } },
		tempoMap, signatureMap };
	const set = createTempoSignatureRuntimeHandlers()['tempo/set'];
	set(project, { type: 'tempo/set', bpm: 60 });
	assert.equal(reads, 2 * 63);
	assert.deepEqual(tempoMap.events[63]?.beat, { num: 125, den: 2 });
	const malformed = { ...tempoMap, events: [
		tempoMap.events[0]!, { ...tempoMap.events[1]!, samplePosition: '24000' },
	] };
	assert.throws(() => set({ ...project, tempoMap: malformed }, { type: 'tempo/set', bpm: 90 }), /positions must increase|samplePosition/u);
});

test('sample-locked batch edits rederive only the affected suffix with each child admitted', context => {
	const bpm = { num: 120, den: 1 };
	const size = 128;
	const events = createFixtureArray(size, (index) => ({
		id: `old-${index}`, samplePosition: index * 24_000, beat: { num: index, den: 1 }, bpm,
	}));
	const project = createCurrentAudioEditorProject({
		now: CREATED_AT, sampleRate: 48_000, tempoMap: { mode: 'sampleLocked', events },
	});
	const commands = [
		...events.slice(1).reverse().map(({ id }) => createRemoveTempoEventCommand(id)),
		...createFixtureArray(size - 1, (index) => createAddTempoEventCommand({
			id: `new-${index}`, samplePosition: (index + 1) * 24_000, bpm,
		})),
	];
	const freeze = Object.freeze;
	let rationals = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'num' in value && 'den' in value) rationals++;
		return freeze(value);
	});
	const replaced = apply(project, { type: 'batch', commands });
	assert.ok(rationals < 30 * size, `reconciled ${rationals} rationals across ${size} events`);
	assert.deepEqual(tempoEvents(replaced).map(({ id }) => id),
		['old-0', ...createFixtureArray(size - 1, (index) => `new-${index}`)]);
	assert.deepEqual(replaced.tempoMap.events.map(({ beat }) => beat), project.tempoMap.events.map(({ beat }) => beat));
	assert.equal(replaced.revision, project.revision + 1);

	const mixed = [
		createUpdateTempoEventCommand('new-0', { bpm: { num: 60, den: 1 }, samplePosition: 84_000 }),
		createRemoveTempoEventCommand('new-5'),
		createSetTempoMapModeCommand('musical'),
		createSetTempoMapModeCommand('sampleLocked'),
		createUpdateTempoEventCommand('new-3', { samplePosition: 36_000 }),
	];
	assert.deepEqual(apply(replaced, { type: 'batch', commands: mixed }).tempoMap,
		mixed.reduce((current, command) => apply(current, command), replaced).tempoMap);

	assert.throws(() => apply(replaced, { type: 'batch', commands: [
		createUpdateTempoEventCommand('new-126', { bpm: { num: 997, den: 1 } }),
		createAddTempoEventCommand({ id: 'overflow', samplePosition: Number.MAX_SAFE_INTEGER - 1, bpm }),
		createRemoveTempoEventCommand('overflow'),
	] }), /safe integer domain/u);
	assert.throws(() => apply(replaced, { type: 'batch', commands: [
		createRemoveTempoEventCommand('new-126'),
		createAddTempoEventCommand({ id: 'new-2', samplePosition: 3_120_000, bpm }),
	] }), /ID.*already exists/u);
	assert.throws(() => apply(replaced, { type: 'batch', commands: [
		createRemoveTempoEventCommand('new-126'),
		createAddTempoEventCommand({ id: 'duplicate', samplePosition: 24_000, bpm }),
	] }), /sample position.*already exists/u);
	assert.equal(replaced.tempoMap.events.length, size);
});

test('a musical batch proves exact inverse closure at each changed tempo event', context => {
	const size = 128;
	const project = createCurrentAudioEditorProject({ now: CREATED_AT });
	const bpm = { num: 120, den: 1 };
	const commands = createFixtureArray(size - 1, (index) => createAddTempoEventCommand({
		id: `held-${index}`, beat: { num: 7 * index + 1, den: 7 }, bpm,
	}));
	const freeze = Object.freeze;
	let exactQuanta = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'numerator' in value && value.numerator === 1n
			&& 'denominator' in value && value.denominator === 24_000n) exactQuanta++;
		return freeze(value);
	});
	const edited = apply(project, { type: 'batch', commands });
	assert.ok(exactQuanta < 5 * size, `checked ${exactQuanta} sample quanta across ${size} events`);
	assert.deepEqual(edited.tempoMap.events.slice(1).map(({ beat }) => beat), commands.map(({ event }) => event.beat));
	assert.throws(() => apply(project, { type: 'batch', commands: [
		commands[0]!,
		createAddTempoEventCommand({ id: 'overflow', beat: { num: 1, den: Number.MAX_SAFE_INTEGER }, bpm }),
		createRemoveTempoEventCommand('overflow'),
	] }), /safe rational denominator/u);
	assert.equal(project.tempoMap.events.length, 1);
});

test('sample-locked tempo CRUD derives exact beats from authoritative sample positions', () => {
	let project = createCurrentAudioEditorProject({
		id: 'sample-locked-crud', now: CREATED_AT, sampleRate: 48_000,
		tempoMap: { mode: 'musical', events: [
			{ id: 'tempo-root', beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 } },
			{ id: 'tempo-second', beat: { num: 4, den: 1 }, bpm: { num: 60, den: 1 } },
		] },
	});
	project = apply(project, createSetTempoMapModeCommand('sampleLocked'));
	assert.deepEqual(tempoEvents(project), [
		{ id: 'tempo-root', beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 }, samplePosition: 0 },
		{ id: 'tempo-second', beat: { num: 4, den: 1 }, bpm: { num: 60, den: 1 }, samplePosition: 96_000 },
	]);

	project = apply(project, createAddTempoEventCommand({
		id: 'tempo-third', samplePosition: 144_000, bpm: { num: 90, den: 1 },
	}));
	assert.deepEqual(tempoEvents(project)[2], {
		id: 'tempo-third', beat: { num: 5, den: 1 }, bpm: { num: 90, den: 1 }, samplePosition: 144_000,
	});

	project = apply(project, createUpdateTempoEventCommand('tempo-root', { bpm: { num: 60, den: 1 } }));
	assert.deepEqual(tempoEvents(project).map(({ beat }) => beat), [
		{ num: 0, den: 1 }, { num: 2, den: 1 }, { num: 3, den: 1 },
	]);
	project = apply(project, createUpdateTempoEventCommand('tempo-third', { samplePosition: 192_000 }));
	assert.deepEqual(tempoEvents(project)[2]?.beat, { num: 4, den: 1 });

	assert.throws(() => apply(project, createAddTempoEventCommand({
		id: 'tempo-duplicate-sample', samplePosition: 96_000, bpm: { num: 90, den: 1 },
	})), /sample position.*already exists/u);
	assert.throws(() => apply(project, createUpdateTempoEventCommand('tempo-third', {
		beat: { num: 8, den: 1 },
	})), /sample-locked.*beat/u);
	assert.throws(() => apply(project, {
		type: 'tempo-event/add',
		event: { id: 'tempo-missing-sample', bpm: { num: 90, den: 1 } },
	} as AudioEditorCommand), /samplePosition/u);

	project = apply(project, createSetTempoMapModeCommand('musical'));
	assert.equal(project.tempoMap.mode, 'musical');
	assert.equal(tempoEvents(project).some((event) => Object.hasOwn(event, 'samplePosition')), false);
});

test('signature CRUD preserves stable identity, bar ordering, and legacy first-signature projection', () => {
	let project = createCurrentAudioEditorProject({ id: 'signature-crud', now: CREATED_AT });
	project = apply(project, createAddSignatureEventCommand({
		id: 'signature-outro', bar: 12, numerator: 5, denominator: 4,
	}));
	project = apply(project, createAddSignatureEventCommand({
		id: 'signature-middle', bar: 4, numerator: 7, denominator: 8,
	}));
	assert.deepEqual(signatureEvents(project).map(({ id, bar }) => ({ id, bar })), [
		{ id: 'signature-1', bar: 0 },
		{ id: 'signature-middle', bar: 4 },
		{ id: 'signature-outro', bar: 12 },
	]);

	project = apply(project, createUpdateSignatureEventCommand('signature-outro', {
		bar: 8, numerator: 3, denominator: 2,
	}));
	assert.deepEqual(signatureEvents(project)[2], {
		id: 'signature-outro', bar: 8, numerator: 3, denominator: 2,
	});
	assert.throws(() => apply(project, createAddSignatureEventCommand({
		id: 'signature-middle', bar: 16, numerator: 4, denominator: 4,
	})), /signature event ID.*already exists/u);
	assert.throws(() => apply(project, createUpdateSignatureEventCommand('signature-outro', { bar: 4 })), /signature event bar.*already exists/u);
	assert.throws(() => apply(project, createUpdateSignatureEventCommand('signature-outro', { denominator: 3 })), /power of two/u);
	assert.throws(() => apply(project, createRemoveSignatureEventCommand('signature-1')), /bar zero.*cannot be removed/u);

	project = apply(project, createUpdateSignatureEventCommand('signature-1', { numerator: 9, denominator: 8 }));
	assert.deepEqual(legacyTempo(project).timeSignature, { numerator: 9, denominator: 8 });
	project = apply(project, createRemoveSignatureEventCommand('signature-middle'));
	assert.deepEqual(signatureEvents(project).map(({ id }) => id), ['signature-1', 'signature-outro']);
});

test('legacy tempo/set updates authoritative map roots and re-derives sample-locked beats', () => {
	let project = createCurrentAudioEditorProject({
		id: 'legacy-tempo-command', now: CREATED_AT, sampleRate: 48_000,
		tempoMap: { mode: 'sampleLocked', events: [
			{ id: 'tempo-root', beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 }, samplePosition: 0 },
			{ id: 'tempo-next', beat: { num: 4, den: 1 }, bpm: { num: 90, den: 1 }, samplePosition: 96_000 },
		] },
	});
	project = apply(project, { type: 'tempo/set', bpm: 137.5, numerator: 7, denominator: 8 });
	assert.deepEqual(tempoEvents(project)[0]?.bpm, { num: 275, den: 2 });
	assert.deepEqual(tempoEvents(project)[1]?.beat, { num: 55, den: 12 });
	assert.deepEqual(signatureEvents(project)[0], {
		id: 'signature-1', bar: 0, numerator: 7, denominator: 8,
	});
	assert.equal(legacyTempo(project).bpm, 137.5);
	assert.deepEqual(legacyTempo(project).timeSignature, { numerator: 7, denominator: 8 });
});

test('bpm-only tempo/set preserves a wider authoritative root signature', () => {
	let project = createCurrentAudioEditorProject({ id: 'wide-root-signature', now: CREATED_AT });
	project = apply(project, createUpdateSignatureEventCommand('signature-1', {
		numerator: 40, denominator: 64,
	}));
	project = apply(project, { type: 'tempo/set', bpm: 137.5 });

	assert.equal(legacyTempo(project).bpm, 137.5);
	assert.deepEqual(legacyTempo(project).timeSignature, { numerator: 40, denominator: 64 });
	assert.deepEqual(signatureEvents(project)[0], {
		id: 'signature-1', bar: 0, numerator: 40, denominator: 64,
	});
});

test('legacy tempo/set recovers a bounded rational from a repeating floating BPM', () => {
	const project = createCurrentAudioEditorProject({ id: 'decimal-legacy-tempo', now: CREATED_AT });
	const edited = apply(project, { type: 'tempo/set', bpm: 33.333333333333336 });

	assert.deepEqual(tempoEvents(edited)[0]?.bpm, { num: 100, den: 3 });
	assert.equal(legacyTempo(edited).bpm, 33.333333333333336);
});

test('tempo commands reflow musical material, preserve sample anchors, and undo atomically', () => {
	const project = reflowProject();
	const before = resolveRuntimeProjectProjection(project);
	assert.deepEqual(runtimeStarts(before), { musical: 96_000, sample: 12_000, label: 96_000 });

	let history = createEditorHistory(project);
	history = executeEditorCommand(history, createUpdateTempoEventCommand('tempo-root', {
		bpm: { num: 60, den: 1 },
	}), { now: EDITED_AT });
	const edited = history.present as AudioEditorProjectCurrent;
	assert.deepEqual(tempoEvents(edited)[0]?.bpm, { num: 60, den: 1 });
	assert.deepEqual(runtimeStarts(resolveRuntimeProjectProjection(edited)), {
		musical: 192_000, sample: 12_000, label: 192_000,
	});
	assert.deepEqual(recordById(edited.clips, 'musical-clip').musicalStartBeat, { num: 4, den: 1 });

	history = undoEditorCommand(history, { now: UNDONE_AT });
	const restored = history.present as AudioEditorProjectCurrent;
	assert.deepEqual(tempoEvents(restored)[0]?.bpm, { num: 120, den: 1 });
	assert.deepEqual(runtimeStarts(resolveRuntimeProjectProjection(restored)), {
		musical: 96_000, sample: 12_000, label: 96_000,
	});
});

function reflowProject(): AudioEditorProjectCurrent {
	const tempoMap = { mode: 'musical', events: [
		{ id: 'tempo-root', beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 } },
	] } as const;
	const source = createAudioSource({
		id: 'source', storageKey: 'source', name: 'Audio', mimeType: 'audio/wav',
		frameCount: 480_000, channelCount: 1, sampleRate: 48_000, originalSampleRate: 48_000,
	});
	const musical = createAudioClip({
		id: 'musical-clip', sourceId: 'source', anchor: 'musical',
		musicalStartBeat: { num: 4, den: 1 }, musicalExtent: 'fixedSamples',
		durationFrames: 24_000, sourceStartFrame: 0, sourceDurationFrames: 24_000,
	}, { projectSampleRate: 48_000, tempoMap });
	const sample = createAudioClip({
		id: 'sample-clip', sourceId: 'source', anchor: 'sample', timelineStartFrame: 12_000,
		durationFrames: 24_000, sourceStartFrame: 24_000, sourceDurationFrames: 24_000,
	});
	const label = createLabel({
		id: 'musical-label', title: 'Cue', color: 'violet', opaqueExtensions: {}, anchor: 'musical',
		startBeat: { num: 4, den: 1 }, endBeat: { num: 5, den: 1 },
	});
	return createCurrentAudioEditorProject({
		id: 'tempo-reflow', now: CREATED_AT, sampleRate: 48_000, tempoMap,
		sources: [source], clips: [musical, sample], tracks: [
			createAudioTrack({ id: 'audio-track', clipIds: ['musical-clip', 'sample-clip'] }),
			createLabelTrack({ id: 'label-track', labels: [label] }),
		],
	});
}

function apply(project: AudioEditorProjectCurrent, command: AudioEditorCommand): AudioEditorProjectCurrent {
	return applyEditorCommand(project, command, { now: EDITED_AT }) as AudioEditorProjectCurrent;
}

function tempoEvents(project: AudioEditorProjectCurrent): readonly Readonly<Record<string, unknown>>[] {
	return project.tempoMap.events as unknown as readonly Readonly<Record<string, unknown>>[];
}

function signatureEvents(project: AudioEditorProjectCurrent): readonly Readonly<Record<string, unknown>>[] {
	return project.signatureMap.events as readonly Readonly<Record<string, unknown>>[];
}

function legacyTempo(project: AudioEditorProjectCurrent): Readonly<Record<string, unknown>> {
	return project.tempo as Readonly<Record<string, unknown>>;
}

function runtimeStarts(project: Readonly<Record<string, unknown>>): Readonly<Record<string, number>> {
	const clips = project.clips as readonly Readonly<Record<string, unknown>>[];
	const tracks = project.tracks as readonly Readonly<Record<string, unknown>>[];
	const labels = tracks.find(({ id }) => id === 'label-track')?.labels as readonly Readonly<Record<string, unknown>>[];
	return {
		musical: Number(recordById(clips, 'musical-clip').timelineStartFrame),
		sample: Number(recordById(clips, 'sample-clip').timelineStartFrame),
		label: Number(recordById(labels, 'musical-label').startFrame),
	};
}

function recordById(
	values: readonly Readonly<Record<string, unknown>>[],
	id: string,
): Readonly<Record<string, unknown>> {
	const value = values.find((candidate) => candidate.id === id);
	if (!value) throw new ReferenceError(`Missing fixture ${id}.`);
	return value;
}
