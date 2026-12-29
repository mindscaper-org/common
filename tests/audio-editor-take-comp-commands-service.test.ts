/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { applyEditorCommand } from '../src/common/editor/commands.js';
import type { AudioEditorCommand } from '../src/common/editor/commands/protocol.ts';
import {
	createTakeCompService,
} from '../src/common/editor/controller/track-audio/internal/take-comp/take-comp-service.ts';
import {
	createEditorHistory,
	executeEditorCommand,
	redoEditorCommand,
	undoEditorCommand,
} from '../src/common/editor/history.js';
import {
	cloneCurrentAudioEditorProject,
	loadCurrentAudioEditorProject,
} from '../src/common/editor/project-current.ts';
import {
	createAudioEditorProjectV17,
	type AudioEditorProjectV17,
} from '../src/common/editor/project-v17.ts';
import {
	createTakeCompDocumentGroupsV17,
	projectTakeCompDocumentGroupToCore,
	type TakeCompDocumentGroup,
} from '../src/common/editor/take-comp-document-v17.ts';
import { normalizeTakeCompGroup } from '../src/common/editor/take-comp-domain.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';

import {
	TAKE_COMMAND_NOW as NOW, commandObject, flattenPublication, takeCommandGroup as group, takeCommandProject as project,
} from './helpers/take-comp-command-fixture.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

test('take-comp document projection has one core-domain authority', () => {
	const document = group() as unknown as TakeCompDocumentGroup;
	const core = projectTakeCompDocumentGroupToCore(document);
	assert.deepEqual(core, {
		id: 'group-a', startSample: 100, endSample: 500,
		laneOrder: ['lane-a', 'lane-b'],
		lanes: [{ id: 'lane-a' }, { id: 'lane-b' }],
		takes: [{ id: 'take-a', laneId: 'lane-a' }, { id: 'take-b', laneId: 'lane-b' }],
		compRegions: [{
			id: 'original', takeId: 'take-a', startSample: 100, endSample: 500,
		}],
	});
	assert.equal(core.lanes, document.lanes);
	assert.notEqual(core.takes, document.takes);
	assert.equal(core.compRegions, document.compRegions);
});

test('an admitted take document projects its already normalized planning group', () => {
	const admitted = project().takeGroups[0]!;
	const core = projectTakeCompDocumentGroupToCore(admitted);

	assert.equal(projectTakeCompDocumentGroupToCore(admitted), core);
	assert.equal(normalizeTakeCompGroup(core), core);
	assert.equal(core.compRegions, admitted.compRegions);
	assert.equal(Object.isFrozen(core), true);

	const mutable = structuredClone(admitted);
	assert.notEqual(projectTakeCompDocumentGroupToCore(mutable), core);
	assert.equal(Object.isFrozen(mutable), false);
	const shortenedSource = { ...project(), sources: [{ id: 'source-a', kind: 'audio', frameCount: 20 }] };
	assert.throws(() => createTakeCompDocumentGroupsV17([admitted], shortenedSource), /exceeds source bounds/u);
});

test('sequence membership reuses the canonical track IDs admitted by take documents', context => {
	const ids = createFixtureArray(64, (index) => `owned-track-${index}`);
	const tracks = ids.map(id => ({ id, type: 'audio' }));
	const sequence = { id: 'take-sequence', trackIds: ids };
	const normalize = String.prototype.normalize;
	let validations = 0;
	context.mock.method(String.prototype, 'normalize', function (this: string, form?: string) {
		if (this.startsWith('owned-track-')) validations++;
		return normalize.call(this, form);
	});
	assert.deepEqual(createTakeCompDocumentGroupsV17([], { sources: [], tracks, sequences: [sequence] }), []);
	assert.equal(validations, ids.length);
	assert.throws(() => createTakeCompDocumentGroupsV17([], {
		sources: [], tracks, sequences: [{ ...sequence, trackIds: [' malformed'] }],
	}), /canonical non-empty string/u);
});

test('global take identity checks consume admitted collections directly', () => {
	const base = project();
	const map = Array.prototype.map;
	let identityArrays = 0;
	Array.prototype.map = function <Result>(
		this: unknown[],
		callback: (entry: unknown, index: number, entries: unknown[]) => Result,
		thisArg?: unknown,
	): Result[] {
		const result = Reflect.apply(map, this, [callback, thisArg]) as Result[];
		if (Object.isFrozen(this) && this.some(entry => entry && typeof entry === 'object' && 'id' in entry)
			&& result.every(id => typeof id === 'string')) identityArrays++;
		return result;
	};
	try {
		assert.deepEqual(createTakeCompDocumentGroupsV17(base.takeGroups, base), base.takeGroups);
	} finally {
		Array.prototype.map = map;
	}
	assert.equal(identityArrays, 0);

	const [admitted] = base.takeGroups;
	assert.throws(() => createTakeCompDocumentGroupsV17([admitted, { ...admitted, id: 'group-b' }], base),
		/Duplicate take\/comp identity lane-a/u);
});

test('take document arrays use captured own length instead of proxy property reads', () => {
	const base = project();
	const sequence = base.sequences[0]!;
	let lengthReads = 0;
	function ownDataArray<Value>(entries: readonly Value[]): readonly Value[] {
		return new Proxy(entries, {
			get(target, key, receiver) {
				if (key === 'length') {
					lengthReads++;
					throw new Error('ordinary length reads must not run during admission');
				}
				return Reflect.get(target, key, receiver) as unknown;
			},
		});
	}
	const input = {
		...base, sources: ownDataArray(base.sources), tracks: ownDataArray(base.tracks),
		sequences: ownDataArray([{ ...sequence, trackIds: ownDataArray(sequence.trackIds) }]),
	};
	assert.deepEqual(createTakeCompDocumentGroupsV17(ownDataArray(base.takeGroups), input), base.takeGroups);
	assert.equal(lengthReads, 0);
});

test('take source bounds use the local span at the last safe timeline samples', () => {
	const last = Number.MAX_SAFE_INTEGER;
	const startSample = last - 2;
	const base = {
		tracks: [{ id: 'track-a', type: 'audio' }],
		sequences: [{ id: 'main-sequence', trackIds: ['track-a'] }],
	};
	const candidate = (endSample: number, sourceStartSample: number) => [group({
		startSample, endSample, laneOrder: ['lane-a'], lanes: [{ id: 'lane-a' }],
		takes: [{ id: 'take-a', laneId: 'lane-a', sourceId: 'source-a', startSample, endSample, sourceStartSample }],
		compRegions: [],
	})];
	const sources = (frameCount: number) => [{ id: 'source-a', kind: 'audio', frameCount }];

	assert.throws(() => createTakeCompDocumentGroupsV17(candidate(last, 2), { ...base, sources: sources(3) }),
		/exceeds source bounds/u);
	const [valid] = createTakeCompDocumentGroupsV17(candidate(last - 1, 5), { ...base, sources: sources(6) });
	assert.equal(valid?.takes[0]?.sourceStartSample, 5);
});

test('empty take-comp validates media ownership without recording track ranks', context => {
	const sources = createFixtureArray(256, (index) => ({ id: `source-${index}` }));
	const tracks = createFixtureArray(256, (index) => ({ id: `track-${index}` }));
	const sequences = [{ id: 'sequence-a', trackIds: tracks.map(({ id }) => id) }];
	const document = { sources, tracks, sequences };
	const set = Map.prototype.set;
	let writes = 0;
	context.mock.method(Map.prototype, 'set', function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
		writes++;
		return set.call(this, key, value);
	});

	assert.deepEqual(createTakeCompDocumentGroupsV17([], document), []);
	assert.ok(writes <= 513, `wrote ${writes} inventory entries`);
	assert.throws(() => createTakeCompDocumentGroupsV17([], { ...document, sources: [sources[0], sources[0]] }),
		/Duplicate source ID/u);
	assert.throws(() => createTakeCompDocumentGroupsV17([], {
		...document, sequences: [{ ...sequences[0], trackIds: ['missing'] }],
	}), /references missing track/u);
});

test('take document admission validates inventory from its existing data snapshot', () => {
	const base = project();
	const inventory = new Set<unknown>([base.sources[0], base.tracks[0], base.sequences[0]]);
	const map = Array.prototype.map;
	let copies = 0;
	Array.prototype.map = function <Value, Result>(
		this: Value[], select: (value: Value, index: number, array: Value[]) => Result, thisArg?: unknown,
	): Result[] {
		if (inventory.has(this[0])) copies++;
		return Reflect.apply(map, this, [select, thisArg]) as Result[];
	};
	let admitted: ReturnType<typeof createTakeCompDocumentGroupsV17>;
	try {
		admitted = createTakeCompDocumentGroupsV17(base.takeGroups, base);
	} finally {
		Array.prototype.map = map;
	}

	assert.deepEqual(admitted, base.takeGroups);
	assert.equal(copies, 0);
	assert.throws(() => createTakeCompDocumentGroupsV17([], { ...base, tracks: [null] }), /project.tracks\[0\] must be an object/u);
});

test('take document region checks reuse the enrolled source spans', context => {
	const base = project();
	const set = Map.prototype.set;
	let enrolled = 0;
	context.mock.method(Map.prototype, 'set', function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
		if (key === 'take-a' && value && typeof value === 'object' && 'sourceStartSample' in value) enrolled++;
		return set.call(this, key, value);
	});
	assert.deepEqual(createTakeCompDocumentGroupsV17(base.takeGroups, base), base.takeGroups);
	assert.equal(enrolled, 1);
});

test('take document intake reuses the admitted PCM bounds shared by many takes', context => {
	const base = project();
	const source = base.sources.find(({ id }) => id === 'source-a')!;
	let boundsReads = 0;
	const ownSource = new Proxy(source, {
		getOwnPropertyDescriptor(target, key) {
			if (key === 'frameCount') boundsReads++;
			return Reflect.getOwnPropertyDescriptor(target, key);
		},
	});
	const normalize = String.prototype.normalize;
	let sourceIdChecks = 0;
	context.mock.method(String.prototype, 'normalize', function (this: string, form?: string) {
		if (this === 'source-a') sourceIdChecks++;
		return normalize.call(this, form);
	});
	const takes = createFixtureArray(64, (index) => ({
		id: `owned-take-${String(index)}`, laneId: 'lane-a', sourceId: 'source-a',
		startSample: 100, endSample: 500, sourceStartSample: index,
	}));
	const candidate = group({ takes, compRegions: [] });
	const doc = { ...base, sources: [ownSource] };
	assert.equal(createTakeCompDocumentGroupsV17([candidate], doc)[0]?.takes.length, 64);
	assert.equal(boundsReads, 1);
	assert.equal(sourceIdChecks, 1);
	assert.throws(() => createTakeCompDocumentGroupsV17([candidate], { ...doc, sources: [{ ...source, frameCount: 400 }] }),
		/exceeds source bounds/u);
	assert.throws(() => createTakeCompDocumentGroupsV17([{ ...candidate, takes: [{ ...takes[0], sourceId: ' invalid' }] }], doc),
		/canonical non-empty string/u);
});

test('serializable V17 commands create, replace, and remove canonical take groups fail-closed', () => {
	const empty = project([]);
	const added = applyEditorCommand(empty, {
		type: 'take-comp/group-add', group: commandObject(group()),
	}, { now: NOW });
	assert.deepEqual(added.takeGroups.map(({ id }) => id), ['group-a']);
	assert.equal(added.revision, empty.revision + 1);

	const replacement = {
		...added.takeGroups[0],
		compRegions: [{ id: 'replacement', takeId: 'take-b', startSample: 100, endSample: 500 }],
	};
	const updated = applyEditorCommand(added, {
		type: 'take-comp/group-update', groupId: 'group-a', group: commandObject(replacement),
	}, { now: NOW });
	assert.deepEqual(updated.takeGroups[0]?.compRegions, [
		{ id: 'replacement', takeId: 'take-b', startSample: 100, endSample: 500 },
	]);
	assert.equal(updated.takeGroups[0]?.takes[0]?.sourceId, 'source-a');

	const removed = applyEditorCommand(updated, {
		type: 'take-comp/group-remove', groupId: 'group-a',
	}, { now: NOW });
	assert.deepEqual(removed.takeGroups, []);
	assert.deepEqual(empty.takeGroups, [], 'commands never mutate the input document');

	assert.throws(() => applyEditorCommand(empty, {
		type: 'take-comp/group-add',
		group: commandObject(group({
			takes: [{
				id: 'take-a', laneId: 'lane-a', sourceId: 'missing',
				startSample: 100, endSample: 500, sourceStartSample: 0,
			}],
		})),
	}, { now: NOW }), /missing source/iu);
	assert.deepEqual(empty.takeGroups, []);

	assert.throws(() => applyEditorCommand(added, {
		type: 'take-comp/group-update', groupId: 'group-a',
		group: commandObject({ ...added.takeGroups[0], id: 'renamed-group' }),
	}, { now: NOW }), /identity is immutable/iu);
	const { takeGroups: _retiredTakeGroups, ...retiredV16 } = createAudioEditorProjectV17({ id: 'v16', now: NOW });
	assert.throws(() => applyEditorCommand({ ...retiredV16, schemaVersion: 16 } as never, {
		type: 'take-comp/group-add', group: commandObject(group()),
	}, { now: NOW }), /current audio editor project/iu);
});

test('the controller plans audition and commits promotion and boundary edits as atomic group updates', () => {
	const fixture = serviceFixture(project());
	assert.deepEqual(fixture.service.auditionTake('group-a', 'take-b'), {
		kind: 'audition-take', groupId: 'group-a', takeId: 'take-b', laneId: 'lane-b',
		startSample: 100, endSample: 500,
	});
	assert.deepEqual(fixture.service.auditionLane('group-a', 'lane-b'), {
		kind: 'audition-lane', groupId: 'group-a', laneId: 'lane-b',
		takes: [{
			kind: 'audition-take', groupId: 'group-a', takeId: 'take-b', laneId: 'lane-b',
			startSample: 100, endSample: 500,
		}],
	});

	fixture.service.promoteTake('group-a', {
		takeId: 'take-b', regionId: 'promoted', startSample: 200, endSample: 300,
		rightRemainderRegionId: 'original-right',
	});
	assert.deepEqual(fixture.present().takeGroups[0]?.compRegions, [
		{ id: 'original', takeId: 'take-a', startSample: 100, endSample: 200 },
		{ id: 'promoted', takeId: 'take-b', startSample: 200, endSample: 300 },
		{ id: 'original-right', takeId: 'take-a', startSample: 300, endSample: 500 },
	]);
	assert.equal(fixture.present().takeGroups[0]?.takes[1]?.sourceId, 'source-b');
	fixture.service.editSharedCompBoundary('group-a', {
		leftRegionId: 'original', rightRegionId: 'promoted', boundarySample: 225,
	});
	fixture.service.editCompBoundary('group-a', {
		regionId: 'original-right', edge: 'start', boundarySample: 325,
	});
	assert.deepEqual(fixture.present().takeGroups[0]?.compRegions, [
		{ id: 'original', takeId: 'take-a', startSample: 100, endSample: 225 },
		{ id: 'promoted', takeId: 'take-b', startSample: 225, endSample: 300 },
		{ id: 'original-right', takeId: 'take-a', startSample: 325, endSample: 500 },
	]);
	assert.equal(fixture.commands.length, 3);
	assert.equal(fixture.present().revision, project().revision + 3);

	fixture.setEditingBlocked(true);
	assert.throws(() => fixture.service.removeGroup('group-a'), /Editing is blocked/u);
	assert.equal(fixture.commands.length, 3);
});

test('the controller reads take plans from exact Soundscaper V21 authority in one admission', context => {
	const v17 = project();
	const v21 = createSoundscaperProject({
		...v17,
		mixer: undefined,
	}) as unknown as AudioEditorProjectV17;
	const service = createTakeCompService({
		lifetime: { assertActive: () => undefined },
		getProject: () => v21,
		editingBlocked: () => false,
		commit: () => undefined,
	});
	const normalize = String.prototype.normalize;
	let groupNormalizations = 0;
	context.mock.method(String.prototype, 'normalize', function (this: string, form?: string) {
		if (this === 'group-a') groupNormalizations++;
		return normalize.call(this, form);
	});
	assert.deepEqual(service.auditionTake('group-a', 'take-b'), {
		kind: 'audition-take', groupId: 'group-a', takeId: 'take-b', laneId: 'lane-b',
		startSample: 100, endSample: 500,
	});
	assert.equal(groupNormalizations, 2);
});

test('a controller comp edit retains the admitted media-enriched take inventory', context => {
	const base = project();
	const commands: AudioEditorCommand[] = [];
	const service = createTakeCompService({
		lifetime: { assertActive: () => undefined }, getProject: () => base, editingBlocked: () => false,
		commit(command) { commands.push(command); },
	});
	const set = Map.prototype.set;
	let takeEnrollments = 0;
	context.mock.method(Map.prototype, 'set', function (this: Map<unknown, unknown>, id: unknown, value: unknown) {
		if (id === 'take-a' && value && typeof value === 'object' && 'sourceStartSample' in value) takeEnrollments++;
		return set.call(this, id, value);
	});

	service.editCompBoundary('group-a', { regionId: 'original', edge: 'end', boundarySample: 425 });
	assert.equal(takeEnrollments, 1, 'full V17 validation supplies the same admitted take inventory to the edit');
	const [command] = commands;
	assert.ok(command?.type === 'take-comp/group-update');
	assert.deepEqual(command.group.takes, base.takeGroups[0]?.takes);
	assert.deepEqual(command.group.compRegions, [{ id: 'original', takeId: 'take-a', startSample: 100, endSample: 425 }]);
});

test('the controller creates, replaces, and removes groups only after full document validation', () => {
	const fixture = serviceFixture(project([]));
	fixture.service.createGroup(group());
	const replacement = {
		...fixture.present().takeGroups[0],
		compRegions: [{ id: 'replacement', takeId: 'take-b', startSample: 100, endSample: 500 }],
	};
	fixture.service.updateGroup('group-a', replacement);
	assert.deepEqual(fixture.present().takeGroups[0]?.compRegions, [
		{ id: 'replacement', takeId: 'take-b', startSample: 100, endSample: 500 },
	]);
	fixture.service.removeGroup('group-a');
	assert.deepEqual(fixture.present().takeGroups, []);
	assert.deepEqual(fixture.commands.map(({ type }) => type), [
		'take-comp/group-add', 'take-comp/group-update', 'take-comp/group-remove',
	]);

	const invalid = serviceFixture(project([]));
	assert.throws(() => invalid.service.createGroup(group({
		trackId: 'missing-track',
	})), /missing track/iu);
	assert.equal(invalid.commands.length, 0, 'invalid state never crosses the commit boundary');
});

test('take mutations refuse locked ownership in both the service and low-level command boundary', () => {
	const locked = project([group()], true);
	const fixture = serviceFixture(locked);
	assert.throws(() => fixture.service.promoteTake('group-a', {
		takeId: 'take-b', regionId: 'promoted', startSample: 200, endSample: 300,
		rightRemainderRegionId: 'original-right',
	}), /Track track-a is locked/u);
	assert.equal(fixture.commands.length, 0);
	assert.throws(() => applyEditorCommand(locked, {
		type: 'take-comp/group-remove', groupId: 'group-a',
	}, { now: NOW }), /Track track-a is locked/u);
	assert.throws(() => applyEditorCommand(project([], true), {
		type: 'take-comp/group-add', group: commandObject(group()),
	}, { now: NOW }), /Track track-a is locked/u);
});

test('flatten publication is exact, stale-safe, one-step undoable, and survives clone and reopen', () => {
	let history = createEditorHistory(project());
	const commands: AudioEditorCommand[] = [];
	const service = createTakeCompService({
		lifetime: { assertActive: () => undefined },
		getProject: () => history.present as AudioEditorProjectV17,
		editingBlocked: () => false,
		commit(command) {
			commands.push(command);
			history = executeEditorCommand(history, command, { now: NOW });
			return history.present;
		},
	});
	const preparation = service.prepareFlatten('group-a', 'flatten-op', 'flat-clip');
	assert.deepEqual(preparation.renderPlan.segments.map(({ kind }) => kind), ['take']);
	assert.equal(preparation.documentSnapshot.takes[1]?.sourceId, 'source-b');
	service.publishFlatten(preparation, flattenPublication());

	let present = history.present as AudioEditorProjectV17;
	assert.deepEqual(present.takeGroups, []);
	assert.equal(present.sources.some(({ id }) => id === 'flat-source'), true);
	assert.equal(present.clips.some(({ id }) => id === 'flat-clip'), true);
	assert.deepEqual(present.tracks[0]?.clipIds, ['flat-clip']);
	assert.equal(commands.length, 1);
	assert.equal(commands[0]?.type, 'take-comp/flatten');

	history = undoEditorCommand(history, { now: NOW });
	present = history.present as AudioEditorProjectV17;
	assert.deepEqual(present.takeGroups.map(({ id }) => id), ['group-a']);
	assert.equal(present.sources.some(({ id }) => id === 'flat-source'), false);
	assert.deepEqual(present.tracks[0]?.clipIds, []);
	history = redoEditorCommand(history, { now: NOW });
	present = history.present as AudioEditorProjectV17;
	assert.deepEqual(present.takeGroups, []);
	assert.deepEqual(present.tracks[0]?.clipIds, ['flat-clip']);

	const clone = cloneCurrentAudioEditorProject(history.present as AudioEditorProjectV17);
	const reopened = loadCurrentAudioEditorProject(JSON.parse(JSON.stringify(clone)) as unknown);
	assert.deepEqual(reopened, { project: clone, readOnly: false, reason: null });
	assert.notStrictEqual(reopened.project, clone);
});

test('flatten rejects inexact publications and a rendered snapshot invalidated by an intervening edit', () => {
	const inexact = serviceFixture(project());
	const preparation = inexact.service.prepareFlatten('group-a', 'flatten-op', 'flat-clip');
	const bad = flattenPublication();
	assert.throws(() => inexact.service.publishFlatten(preparation, {
		...bad,
		source: commandObject({ ...bad.source, frameCount: 399 }),
	}), /exact project-rate audio/iu);
	assert.equal(inexact.commands.length, 1, 'the rejected command reached the atomic command validator');
	assert.deepEqual(inexact.present().takeGroups.map(({ id }) => id), ['group-a']);
	assert.equal(inexact.present().sources.some(({ id }) => id === 'flat-source'), false);

	const stale = serviceFixture(project());
	const stalePreparation = stale.service.prepareFlatten('group-a', 'flatten-op', 'flat-clip');
	stale.service.promoteTake('group-a', { takeId: 'take-b', regionId: 'replacement' });
	const before = structuredClone(stale.present());
	assert.throws(
		() => stale.service.publishFlatten(stalePreparation, flattenPublication()),
		/changed after flatten rendering began/iu,
	);
	assert.deepEqual(stale.present(), before);
	assert.throws(
		() => stale.service.prepareFlatten('group-a', 'same-id', 'same-id'),
		/operationId and outputId must be distinct/iu,
	);
});

function serviceFixture(initial: AudioEditorProjectV17): {
	readonly service: ReturnType<typeof createTakeCompService>;
	readonly commands: AudioEditorCommand[];
	present(): AudioEditorProjectV17;
	setEditingBlocked(value: boolean): void;
} {
	let present = initial;
	let blocked = false;
	const commands: AudioEditorCommand[] = [];
	const service = createTakeCompService({
		lifetime: { assertActive: () => undefined },
		getProject: () => present,
		editingBlocked: () => blocked,
		commit(command) {
			commands.push(command);
			present = applyEditorCommand(present, command, { now: NOW });
			return present;
		},
	});
	return {
		service,
		commands,
		present: () => present,
		setEditingBlocked: (value) => { blocked = value; },
	};
}
