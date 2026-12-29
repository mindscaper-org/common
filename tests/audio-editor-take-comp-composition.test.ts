/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { applyEditorCommand } from '../src/common/editor/commands.js';
import type { AudioEditorCommand } from '../src/common/editor/commands/protocol.ts';
import { createTakeCompControllerComposition, type TakeCompCompositionDependencies } from '../src/common/editor/controller/track-audio/internal/take-comp/take-comp-composition.ts';
import { EditorControllerLifetime } from '../src/common/editor/controller/shared/lifecycle.ts';
import type { AudioBufferLike } from '../src/common/editor/controller/source/source-audio.ts';
import type { DerivedSourceRecord } from '../src/common/editor/controller/track-audio/track-domain-types.ts';
import {
	createAudioSource,
	createAudioTrack,
} from '../src/common/editor/project-media-factory.ts';
import { createAudioEditorProjectV17, type AudioEditorProjectV17 } from '../src/common/editor/project-v17.ts';
import { createImportedSourceProvenance, type SourceProvenanceV1 } from '../src/common/editor/source-provenance.ts';
import { formatPresentationMessage, type LocalizedPresentationMessage } from '../src/common/i18n/presentation-message.ts';
import { deferred } from './helpers/async-test-control.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const NOW = '2026-08-12T12:00:00.000Z';

test('an audition resumed by output replacement retains the next Pause action', async () => {
	const fixture = compositionFixture();
	await fixture.composition.auditionTake('group-a', 'take-b');
	const engine = fixture.previewEngines[0]!;
	engine.emit('paused');
	engine.emit('playing');
	assert.equal((await fixture.composition.auditionTake('group-a', 'take-b')).state, 'paused');
	assert.equal(engine.pauseCount, 1);
	await fixture.composition.stopAudition();
	engine.emit('playing');
	assert.equal((await fixture.composition.auditionTake('group-a', 'take-b')).state, 'playing');
	await fixture.composition.dispose();
});

test('take flatten statuses carry owned identities while published media names stay stable', async () => {
	const statuses: Array<{ message: string; localization?: LocalizedPresentationMessage }> = [];
	const fixture = compositionFixture({
		copy: { 'ui.takeComp.rendering': 'Rendu de la compilation', 'ui.takeComp.flattened': 'Compilation aplatie' },
		onStatus: (message, _state, localization) => statuses.push({ message, localization }),
	});
	await fixture.composition.flatten('group-a');
	assert.deepEqual(statuses.map(({ message }) => message), ['Rendu de la compilation', 'Compilation aplatie']);
	assert.deepEqual(statuses.map(({ localization }) => localization?.key), ['ui.takeComp.rendering', 'ui.takeComp.flattened']);
	assert.equal(formatPresentationMessage({ 'ui.takeComp.flattened': 'Zusammenstellung gerendert' }, statuses[1]!.localization!),
		'Zusammenstellung gerendert');
	assert.equal(fixture.project().clips.at(-1)?.title, 'group-a — flattened take');
	assert.deepEqual(fixture.persistedProvenance?.contributions.map(({ id }) => id), ['source-a']);
});

test('take and lane audition use an isolated exact-source preview and toggle without document edits', async () => {
	const prepared: string[][] = [];
	const fixture = compositionFixture({ prepareSources: async sourceIds => {
		prepared.push([...sourceIds]);
		return { sourceBuffers: new Map(), chunkSources: new Map(sourceIds.map(id => [id, { sourceId: id }])) };
	} });
	const take = await fixture.composition.auditionTake('group-a', 'take-b');
	assert.deepEqual(take, {
		key: JSON.stringify(['take', 'group-a', 'take-b']), groupId: 'group-a', laneId: 'lane-b',
		takeIds: ['take-b'], state: 'playing',
	});
	assert.equal(fixture.playbackStops, 1);
	assert.equal(fixture.previewEngines.length, 1);
	const loaded = fixture.previewEngines[0]!.loaded.at(-1) as AudioEditorProjectV17;
	assert.deepEqual(loaded.sources.map(({ id }) => id), ['source-b']);
	assert.deepEqual(fixture.previewEngines[0]!.chunkInputs.at(-1), new Map([['source-b', { sourceId: 'source-b' }]]));
	assert.deepEqual(loaded.clips.map((clip) => ({
		sourceId: clip.sourceId,
		timelineStartFrame: clip.timelineStartFrame,
		sourceStartFrame: clip.sourceStartFrame,
		durationFrames: clip.durationFrames,
	})), [{
		sourceId: 'source-b', timelineStartFrame: 0, sourceStartFrame: 25, durationFrames: 400,
	}]);
	assert.deepEqual(fixture.commands, [], 'audition never mutates history');

	const paused = await fixture.composition.auditionTake('group-a', 'take-b');
	assert.equal(paused.state, 'paused');
	assert.equal(fixture.previewEngines[0]!.pauseCount, 1);
	const lane = await fixture.composition.auditionLane('group-a', 'lane-a');
	assert.deepEqual(lane.takeIds, ['take-a']);
	assert.equal(lane.state, 'playing');
	assert.deepEqual(prepared, [['source-b'], ['source-a']]);
	assert.deepEqual(fixture.previewEngines[0]!.chunkInputs.at(-1), new Map([['source-a', { sourceId: 'source-a' }]]));
	assert.equal(fixture.previewEngines[0]!.stopCount, 1);
	await fixture.composition.dispose();
	assert.equal(fixture.previewEngines[0]!.stopCount, 2);
	assert.equal(fixture.previewEngines[0]!.disposeCount, 1);
});

test('stopping an audition aborts pending source preparation before the isolated player starts', async () => {
	const started = deferred<AbortSignal>();
	const release = deferred<void>();
	const fixture = compositionFixture({ prepareSources: async (_sourceIds, { signal }) => {
		started.resolve(signal);
		await release.promise;
		return { sourceBuffers: new Map(), chunkSources: new Map() };
	} });
	const pending = fixture.composition.auditionTake('group-a', 'take-b');
	const outcome = pending.then(() => null, (error: unknown) => error);
	try {
		const signal = await Promise.race([started.promise, outcome.then(() => null)]);
		assert.ok(signal, 'audition started without preparing the selected source');
		await fixture.composition.stopAudition();
		assert.equal(signal.aborted, true);
	} finally { release.resolve(); }
	const error = await outcome;
	assert.ok(error instanceof Error);
	assert.equal(error.name, 'AbortError');
	assert.deepEqual(fixture.previewEngines, []);
	assert.deepEqual(fixture.commands, []);
});

test('a take audition cannot start in a different project after its initial stop', async () => {
	const fixture = compositionFixture();
	const pending = fixture.composition.auditionTake('group-a', 'take-b');
	fixture.replaceProject({ ...fixture.project(), id: 'another-project' });

	await assert.rejects(pending, /project changed/u);
	assert.equal(fixture.previewEngines.length, 0);
});

test('an audition resolves clip titles from the selected source inventory', async () => {
	const initialProject = project(false);
	let countLookups = false;
	let sourceLookups = 0;
	const sources = new Proxy(initialProject.sources, {
		get(target, key, receiver) {
			if (countLookups && key === 'find') sourceLookups++;
			return Reflect.get(target, key, receiver) as unknown;
		},
	});
	const fixture = compositionFixture({
		initialProject: { ...initialProject, sources },
		async prepareSources() {
			countLookups = true;
			return { sourceBuffers: new Map(), chunkSources: new Map() };
		},
	});

	await fixture.composition.auditionTake('group-a', 'take-b');
	const loaded = fixture.previewEngines[0]?.loaded[0] as AudioEditorProjectV17;
	assert.equal(loaded.clips[0]?.title, 'Take B');
	assert.equal(sourceLookups, 0);
	await fixture.composition.dispose();
});

test('whole-lane audition resolves its takes without a fresh search for each ID', async () => {
	const base = project(false);
	const group = base.takeGroups[0]!;
	const takes = createFixtureArray(64, (index) => ({
		...group.takes[0], id: `multi-take-${String(index).padStart(2, '0')}`, sourceStartSample: index,
	}));
	const initialProject = createAudioEditorProjectV17({
		...base, takeGroups: [{ ...group, takes, compRegions: [{ ...group.compRegions[0], takeId: takes[0]?.id }] }],
	});
	const fixture = compositionFixture({ initialProject });
	const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, 'find')!;
	const find = Array.prototype.find;
	let takeSearches = 0;
	Object.defineProperty(Array.prototype, 'find', {
		value(this: unknown[], predicate: unknown, thisArg: unknown): unknown {
			const first = this[0];
			if (first && typeof first === 'object' && 'laneId' in first && 'sourceStartSample' in first) takeSearches++;
			return Reflect.apply(find, this, [predicate, thisArg]) as unknown;
		},
	});
	try {
		const result = await fixture.composition.auditionLane('group-a', 'lane-a');
		assert.deepEqual(result.takeIds, takes.map(({ id }) => id));
	} finally {
		Object.defineProperty(Array.prototype, 'find', descriptor);
		await fixture.composition.dispose();
	}
	assert.equal(takeSearches, 0);
});

test('flattening the auditioned take group retires its isolated preview after publication', async () => {
	const fixture = compositionFixture();
	await fixture.composition.auditionTake('group-a', 'take-b');
	await fixture.composition.flatten('group-a');
	assert.deepEqual(fixture.project().takeGroups, []);
	assert.equal(fixture.previewEngines[0]?.stopCount, 1);
});

test('an audition stops after flatten publication even if its success status throws', async () => {
	const error = new Error('Status sink failed.');
	const fixture = compositionFixture({ onStatus(_message, state) {
		if (state === 'success') throw error;
	} });
	await fixture.composition.auditionTake('group-a', 'take-b');

	await assert.rejects(fixture.composition.flatten('group-a'), error);
	assert.deepEqual(fixture.project().takeGroups, []);
	assert.equal(fixture.previewEngines[0]?.stopCount, 1);
});

test('a retired take-comp preview engine cannot overwrite its replacement with a late state event', async () => {
	const fixture = compositionFixture();
	await fixture.composition.auditionTake('group-a', 'take-b');
	const retired = fixture.previewEngines[0]!;
	await fixture.composition.dispose();

	await fixture.composition.auditionTake('group-a', 'take-b');
	const replacement = fixture.previewEngines[1]!;
	retired.emit('stopped');
	const paused = await fixture.composition.auditionTake('group-a', 'take-b');

	assert.equal(paused.state, 'paused');
	assert.equal(replacement.pauseCount, 1);
	assert.equal(replacement.playCount, 1);
	assert.equal(replacement.loaded.length, 1);
	await fixture.composition.dispose();
});

for (const stop of ['action', 'engine'] as const) {
	test(`a late pause cannot resume an audition stopped by the ${stop}`, async () => {
		const fixture = compositionFixture();
		await fixture.composition.auditionTake('group-a', 'take-b');
		const engine = fixture.previewEngines[0]!;
		if (stop === 'action') await fixture.composition.stopAudition();
		else engine.emit('stopped');
		engine.emit('paused');
		assert.equal((await fixture.composition.auditionTake('group-a', 'take-b')).state, 'playing');
		assert.equal(engine.playCount, 2);
		await fixture.composition.dispose();
	});
}

test('a rejected take preview stops its engine and the next audition retries playback', async () => {
	const fixture = compositionFixture({ previewPlayFails: true });
	await assert.rejects(
		fixture.composition.auditionTake('group-a', 'take-b'),
		/preview play failed/u,
	);
	await assert.rejects(
		fixture.composition.auditionTake('group-a', 'take-b'),
		/preview play failed/u,
	);

	assert.equal(fixture.previewEngines[0]?.playCount, 2);
	assert.equal(fixture.previewEngines[0]?.pauseCount, 0);
	assert.equal(fixture.previewEngines[0]?.stopCount, 3);
});

test('a failed replacement audition stops its player after superseding a pending audition', async () => {
	const fixture = compositionFixture({ previewPlayFails: true });
	const first = fixture.composition.auditionTake('group-a', 'take-a');
	const replacement = fixture.composition.auditionTake('group-a', 'take-b');
	await Promise.all([
		assert.rejects(first, { name: 'AbortError' }),
		assert.rejects(replacement, /preview play failed/u),
	]);
	assert.equal(fixture.previewEngines.length, 1);
	assert.equal(fixture.previewEngines[0]?.playCount, 1);
	assert.equal(fixture.previewEngines[0]?.stopCount, 1);
	assert.deepEqual(fixture.commands, []);
	await fixture.composition.dispose();
});

test('range promotion supplies exact split identities and boundary edits remain one command each', () => {
	const fixture = compositionFixture();
	fixture.composition.promoteTake('group-a', {
		takeId: 'take-b', startSample: 200, endSample: 300,
	});
	assert.deepEqual(fixture.project().takeGroups[0]?.compRegions.map((region) => ({
		takeId: region.takeId, startSample: region.startSample, endSample: region.endSample,
	})), [
		{ takeId: 'take-a', startSample: 100, endSample: 200 },
		{ takeId: 'take-b', startSample: 200, endSample: 300 },
		{ takeId: 'take-a', startSample: 300, endSample: 500 },
	]);
	const [left, promoted, right] = fixture.project().takeGroups[0]!.compRegions;
	fixture.composition.editSharedCompBoundary('group-a', {
		leftRegionId: left!.id, rightRegionId: promoted!.id, boundarySample: 225,
	});
	fixture.composition.editCompBoundary('group-a', {
		regionId: right!.id, edge: 'start', boundarySample: 325,
	});
	assert.equal(fixture.commands.length, 3);
	assert.deepEqual(fixture.project().takeGroups[0]?.compRegions.map(({ startSample, endSample }) => (
		[startSample, endSample]
	)), [[100, 225], [225, 300], [325, 500]]);
});

test('flatten renders only the comp partition, persists exact media, and publishes once', async () => {
	const fixture = compositionFixture();
	const result = await fixture.composition.flatten('group-a');
	assert.equal(fixture.renderedProjects.length, 1);
	const rendered = fixture.renderedProjects[0]!;
	assert.deepEqual(rendered.clips.map((clip) => ({
		sourceId: clip.sourceId,
		timelineStartFrame: clip.timelineStartFrame,
		sourceStartFrame: clip.sourceStartFrame,
		durationFrames: clip.durationFrames,
	})), [{
		sourceId: 'source-a', timelineStartFrame: 100, sourceStartFrame: 0, durationFrames: 400,
	}]);
	assert.deepEqual(fixture.renderRanges, [{
		startFrame: 100, endFrame: 500, outputFrames: 400, includeMaster: false,
		includeTrackPan: false, respectMuteSolo: false,
	}]);
	assert.equal(result.publication.source.frameCount, 400);
	assert.equal(result.publication.clip.timelineStartFrame, 100);
	assert.equal(result.publication.clip.durationFrames, 400);
	assert.deepEqual(fixture.commands.map(({ type }) => type), ['take-comp/flatten']);
	assert.deepEqual(fixture.project().takeGroups, []);
	assert.equal(fixture.project().clips.some(({ id }) => id === result.publication.clip.id), true);
	assert.deepEqual(fixture.rollbacks, []);
});

test('flatten reads the exact source offset for a late comp region', async () => {
	const initial = project(false);
	const group = initial.takeGroups[0]!;
	const endSample = Number.MAX_SAFE_INTEGER;
	const startSample = endSample - 400;
	const shifted = createAudioEditorProjectV17({
		...initial, takeGroups: [{
			...group, startSample, endSample,
			takes: group.takes.map(take => ({ ...take, startSample, endSample, sourceStartSample: 3 })),
			compRegions: [{ id: 'last-sample', takeId: 'take-a', startSample: endSample - 1, endSample }],
		}],
	});
	const fixture = compositionFixture({ initialProject: shifted });
	await fixture.composition.flatten('group-a');
	const clip = fixture.renderedProjects[0]?.clips[0];
	assert.equal(clip?.timelineStartFrame, endSample - 1);
	assert.equal(clip?.sourceStartFrame, 402);
	assert.equal(clip?.sourceDurationFrames, 1);
	await fixture.composition.dispose();
});

test('locked and stale flatten attempts fail before publication and roll back persisted media', async () => {
	const locked = compositionFixture({ locked: true });
	await assert.rejects(() => locked.composition.flatten('group-a'), /locked/iu);
	assert.equal(locked.renderedProjects.length, 0);

	let mutateDuringRender = false;
	const stale = compositionFixture({
		onRender: () => {
			if (!mutateDuringRender) return;
			mutateDuringRender = false;
			stale.composition.promoteTake('group-a', {
				takeId: 'take-b', startSample: 200, endSample: 300,
			});
		},
	});
	mutateDuringRender = true;
	await assert.rejects(() => stale.composition.flatten('group-a'), /changed after flatten rendering began/iu);
	assert.equal(stale.commands.filter(({ type }) => type === 'take-comp/flatten').length, 0);
	assert.deepEqual(stale.rollbacks, [['flat-source']]);

	const switched = compositionFixture({ switchProjectAfterPersist: true });
	await assert.rejects(() => switched.composition.flatten('group-a'), /project changed/iu);
	assert.equal(switched.commands.length, 0);
	assert.deepEqual(switched.rollbacks, [['flat-source']]);
});

interface PreviewEngineFixture {
	readonly loaded: unknown[];
	readonly chunkInputs: unknown[];
	playCount: number;
	pauseCount: number;
	stopCount: number;
	disposeCount: number;
	emit(state: string): void;
}

function compositionFixture(options: Readonly<{
	initialProject?: AudioEditorProjectV17;
	locked?: boolean;
	onRender?(): void;
	switchProjectAfterPersist?: boolean;
	previewPlayFails?: boolean;
	prepareSources?: TakeCompCompositionDependencies['prepareSources'];
	copy?: Readonly<Record<string, string>>;
	onStatus?(message: string, state?: string, localization?: LocalizedPresentationMessage): void;
}> = {}) {
	let current = options.initialProject ?? project(options.locked === true);
	const commands: AudioEditorCommand[] = [];
	const previewEngines: PreviewEngineFixture[] = [];
	const renderedProjects: Array<AudioEditorProjectV17> = [];
	const renderRanges: Array<Readonly<Record<string, unknown>>> = [];
	const rollbacks: string[][] = [];
	const ids = new Map<string, number>();
	let playbackStops = 0;
	let persistedProvenance: SourceProvenanceV1 | undefined;
	const lifetime = new EditorControllerLifetime();
	const buffer = audioBuffer(400);
	const composition = createTakeCompControllerComposition({
		copy: options.copy,
		setStatus: options.onStatus,
		lifetime,
		sourceBuffers: new Map(),
		sourceChunkProviders: new Map(),
		prepareSources: options.prepareSources,
		sourceResolver: null,
		derivedSources: {
			async persistRenderedMixSource(rendered: AudioBufferLike, _name: string, provenance?: SourceProvenanceV1) {
				assert.equal(rendered, buffer);
				persistedProvenance = provenance;
				const record = {
					source: {
						id: 'flat-source', storageKey: 'flat-source', name: 'Flat source', mimeType: 'audio/wav',
						frameCount: rendered.length, channelCount: rendered.numberOfChannels,
						sampleRate: rendered.sampleRate, originalSampleRate: rendered.sampleRate,
						sampleFormat: 'float32', chunkFrames: 65_536,
					},
					buffer: rendered,
					channels: [rendered.getChannelData(0)],
				};
				if (options.switchProjectAfterPersist) current = { ...current, id: 'other-project' };
				return record;
			},
			async rollbackDerivedSources(records: readonly Pick<DerivedSourceRecord, 'source'>[]) {
				rollbacks.push(records.map(({ source }) => source.id));
			},
		} as never,
		getProject: () => current,
		editingBlocked: () => false,
		commit(command) {
			const next = applyEditorCommand(current, command, { now: NOW }) as AudioEditorProjectV17;
			commands.push(command);
			current = next;
			return current;
		},
		createId(prefix) {
			const count = (ids.get(prefix) ?? 0) + 1;
			ids.set(prefix, count);
			return `${prefix}-${String(count)}`;
		},
		captureProject: () => ({ generation: 1, projectId: current.id }),
		assertProject: (token) => {
			if (token.projectId !== current.id) throw new Error('project changed');
		},
		createPreviewEngine({ onState }) {
			const fixture: PreviewEngineFixture = {
				loaded: [], chunkInputs: [], playCount: 0, pauseCount: 0, stopCount: 0, disposeCount: 0,
				emit: onState,
			};
			previewEngines.push(fixture);
			return {
				loadProject(value, _buffers, options) { fixture.loaded.push(value); fixture.chunkInputs.push(options?.chunkSources); },
				setSourceResolver: () => undefined,
				async play() {
					fixture.playCount += 1;
					if (options.previewPlayFails) throw new Error('preview play failed');
				},
				pause() { fixture.pauseCount += 1; },
				stop() { fixture.stopCount += 1; },
				async dispose() { fixture.disposeCount += 1; },
			};
		},
		stopPlayback: () => { playbackStops += 1; },
		async renderSnapshot(value, range, _sourceBuffers, _signal, _chunkSources, prepareTimePitchCaches) {
			assert.equal(prepareTimePitchCaches, false, 'the isolated render has no committed cache ownership');
			renderedProjects.push(value as unknown as AudioEditorProjectV17);
			renderRanges.push(range);
			options.onRender?.();
			return buffer;
		},
	});
	return {
		composition, commands, previewEngines, renderedProjects, renderRanges, rollbacks,
		project: () => current,
		replaceProject(value: AudioEditorProjectV17) { current = value; },
		get persistedProvenance() { return persistedProvenance; },
		get playbackStops() { return playbackStops; },
	};
}

function project(locked: boolean): AudioEditorProjectV17 {
	return createAudioEditorProjectV17({
		id: 'take-ui-project', title: 'Take UI project', now: NOW,
		sources: [
			createAudioSource({
				id: 'source-a', storageKey: 'source-a', name: 'Take A',
				frameCount: 1_000, channelCount: 1, sampleRate: 48_000,
				provenance: importedProvenance('source-a'),
			}),
			createAudioSource({
				id: 'source-b', storageKey: 'source-b', name: 'Take B',
				frameCount: 1_000, channelCount: 1, sampleRate: 48_000,
				provenance: importedProvenance('source-b'),
			}),
		],
		tracks: [createAudioTrack({
			id: 'track-a', name: 'Vocal', clipIds: [], locked,
		})],
		sequences: [{ id: 'main-sequence', trackIds: ['track-a'] }],
		primarySequenceId: 'main-sequence',
		takeGroups: [{
			id: 'group-a', sequenceId: 'main-sequence', trackId: 'track-a',
			startSample: 100, endSample: 500,
			laneOrder: ['lane-a', 'lane-b'],
			lanes: [{ id: 'lane-a' }, { id: 'lane-b' }],
			takes: [
				{
					id: 'take-a', laneId: 'lane-a', sourceId: 'source-a',
					startSample: 100, endSample: 500, sourceStartSample: 0,
				},
				{
					id: 'take-b', laneId: 'lane-b', sourceId: 'source-b',
					startSample: 100, endSample: 500, sourceStartSample: 25,
				},
			],
			compRegions: [{
				id: 'original', takeId: 'take-a', startSample: 100, endSample: 500,
			}],
		}],
	});
}

function importedProvenance(id: string) {
	return createImportedSourceProvenance({
		id,
		origin: { kind: 'local-file', originalFileName: `${id}.wav`, mimeType: 'audio/wav' },
	});
}

function audioBuffer(length: number): AudioBufferLike {
	const channel = new Float32Array(length);
	return {
		length,
		numberOfChannels: 1,
		sampleRate: 48_000,
		getChannelData: () => channel,
	};
}
