/* SPDX-License-Identifier: AGPL-3.0-only */

import { createCurrentAudioEditorProject, type AudioEditorProjectCurrent } from '../src/common/editor/project-current.ts';

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
	createAudioClip,
	createAudioSource,
	createAudioTrack,
	createVideoClip,
	createVideoSource,
	createVideoTrack,
} from '../src/common/editor/project-media-factory.ts';
import {
	LINKED_ORIGINAL_BINDING_SCHEMA_VERSION,
	type LinkedOriginalBindingInput,
} from '../src/common/editor/storage/linked-original-binding.ts';
import { LinkedOriginalProjectReachabilityRepository } from '../src/common/editor/storage/linked-original-project-reachability-repository.ts';
import { LINKED_ORIGINAL_PROVISIONAL_ROOT_STORE_NAME } from '../src/common/editor/storage/linked-original-provisional-root.ts';
import { LinkedOriginalRepository } from '../src/common/editor/storage/linked-original-repository.ts';
import { linkedOriginalBindingKey } from '../src/common/editor/storage/linked-original-schema.ts';
import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { request, transact } from '../src/common/media/indexeddb.ts';
import { getMemoryDatabase, type EditorMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { ProjectRepository } from '../src/common/editor/storage/project-repository.ts';
import type { StorageRepositoryPort } from '../src/common/editor/storage/repository-port.ts';
import { projectProtectedLinkedOriginalSourceReferences } from '../src/common/editor/storage/project-publication-options.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const NOW = '2026-08-02T12:00:00.000Z';
const PROJECT_ID = 'linked-original-reachability-project';
const REVISION = 'locator_revision_00000001';

for (const backend of ['memory', 'indexeddb'] as const) {
	test(`${backend} retains exact audio and video roots and prunes both stale kinds`, async (context) => {
		const fixture = await createFixture(context, backend);
		const audio = audioSource('audio-live');
		const video = videoSource('video-live');
		const staleAudio = audioSource('audio-stale');
		const staleVideo = videoSource('video-stale');
		await fixture.projects.save(rootedProject(1, audio, video));
		for (const [index, source] of [audio, video, staleAudio, staleVideo].entries()) {
			await seedBinding(fixture, source, `locator_${source.kind}_${String(index).padStart(16, '0')}`);
		}

		const result = await fixture.reachability.pruneProjectBindings(PROJECT_ID, []);

		assert.deepEqual(result?.durableSourceReferences, [
			{ kind: 'audio', sourceId: audio.id },
			{ kind: 'video', sourceId: video.id },
		]);
		assert.deepEqual(result?.removedLocatorReferences, [
			{ kind: 'audio', locatorId: 'locator_audio_0000000000000002', locatorRevision: REVISION },
			{ kind: 'video', locatorId: 'locator_video_0000000000000003', locatorRevision: REVISION },
		]);
		assert.ok(await fixture.bindings.get(PROJECT_ID, audio.id));
		assert.ok(await fixture.bindings.get(PROJECT_ID, video.id));
		assert.equal(await fixture.bindings.get(PROJECT_ID, staleAudio.id), null);
		assert.equal(await fixture.bindings.get(PROJECT_ID, staleVideo.id), null);
	});
}

test('reachability keys roots and locator aliases by kind', async (context) => {
	const fixture = await createFixture(context, 'memory');
	const audio = audioSource('shared-source');
	await fixture.projects.save(rootedProject(1, audio));
	await seedBinding(fixture, videoSource('shared-source'), 'shared_locator_000000001');
	await seedBinding(fixture, audioSource('stale-audio'), 'same_locator_0000000001');
	await seedBinding(fixture, videoSource('stale-video'), 'same_locator_0000000001');

	const result = await fixture.reachability.pruneProjectBindings(PROJECT_ID, []);

	assert.deepEqual(result?.durableSourceReferences, [{ kind: 'audio', sourceId: 'shared-source' }]);
	assert.deepEqual(result?.removedLocatorReferences, [
		{ kind: 'audio', locatorId: 'same_locator_0000000001', locatorRevision: REVISION },
		{ kind: 'video', locatorId: 'same_locator_0000000001', locatorRevision: REVISION },
		{ kind: 'video', locatorId: 'shared_locator_000000001', locatorRevision: REVISION },
	]);
	assert.equal(await fixture.bindings.get(PROJECT_ID, 'shared-source'), null);
});

test('kindful caller roots protect only their exact binding kind', async (context) => {
	const fixture = await createFixture(context, 'memory');
	await fixture.projects.save(rootedProject(1));
	await seedBinding(fixture, audioSource('protected-source'), 'protected_audio_0000001');

	const protectedResult = await fixture.reachability.pruneProjectBindings(PROJECT_ID, [{
		kind: 'audio',
		sourceId: 'protected-source',
	}]);
	assert.deepEqual(protectedResult?.durableSourceReferences, []);
	assert.deepEqual(protectedResult?.removedLocatorReferences, []);

	const removed = await fixture.reachability.pruneProjectBindings(PROJECT_ID, [{
		kind: 'video',
		sourceId: 'protected-source',
	}]);
	assert.deepEqual(removed?.removedLocatorReferences, [{
		kind: 'audio',
		locatorId: 'protected_audio_0000001',
		locatorRevision: REVISION,
	}]);
});

test('a malformed unrelated mixed row rejects before any deletion', async (context) => {
	const fixture = await createFixture(context, 'memory');
	await fixture.projects.save(rootedProject(1));
	const stale = audioSource('stale-valid');
	await seedBinding(fixture, stale, 'stale_audio_0000000001');
	const unrelated = videoSource('unrelated');
	await seedBinding(fixture, unrelated, 'unrelated_video_000001', 'other-project');
	const key = linkedOriginalBindingKey('other-project', unrelated.id);
	const record = fixture.memory.linkedVideoOriginalBindings.get(key) as Record<string, unknown>;
	fixture.memory.linkedVideoOriginalBindings.set(key, { ...record, path: '/private/original.wav' });

	await assert.rejects(
		fixture.reachability.pruneProjectBindings(PROJECT_ID, []),
		/unsupported field|stored binding record/iu,
	);
	assert.ok(await fixture.bindings.get(PROJECT_ID, stale.id));
});

interface TestSource extends Readonly<Record<string, unknown>> {
	readonly kind: 'audio' | 'video';
	readonly id: string;
}

test('durable root collection avoids indexing the full source inventory', async (context) => {
	const fixture = await createFixture(context, 'memory');
	const live = audioSource('live-source');
	const project = rootedProject(1, live);
	const unused = createFixtureArray(256, (index) => audioSource(`unused-source-${String(index)}`));
	const retained = { ...project, sources: [...project.sources, ...unused] };
	await fixture.projects.save(retained);
	// The production writer compacts unused source metadata before save.
	const saved = fixture.memory.projects.get(PROJECT_ID) as AudioEditorProjectCurrent;
	fixture.memory.projects.set(PROJECT_ID, { ...saved, sources: retained.sources });
	const sourceArrays = new Set(fixture.memory.projects.values());
	for (const revision of fixture.memory.revisions.values()) {
		sourceArrays.add((revision as { project: unknown }).project);
	}
	const knownSourceArrays = new Set<unknown>([...sourceArrays].map((row) => (row as AudioEditorProjectCurrent).sources));
	const repository = new LinkedOriginalProjectReachabilityRepository(fixture.port, {
		validateProject: (value) => sourceArrays.has(value),
	});
	const map = Array.prototype.map;
	let fullSourceMaps = 0;
	Array.prototype.map = function <Value, Result>(
		this: Value[], select: (value: Value, index: number, array: Value[]) => Result, thisArg?: unknown,
	): Result[] {
		if (knownSourceArrays.has(this)) fullSourceMaps++;
		return Reflect.apply(map, this, [select, thisArg]) as Result[];
	};
	try {
		const result = await repository.pruneProjectBindings(PROJECT_ID, []);
		assert.deepEqual(result?.durableSourceReferences, [{ kind: 'audio', sourceId: live.id }]);
		assert.equal(fullSourceMaps, 0);
	} finally {
		Array.prototype.map = map;
	}
});

test('retained revisions only create one durable reference for a shared kind and source ID', async (context) => {
	const fixture = await createFixture(context, 'memory');
	const shared = audioSource('repeated-root');
	for (let revision = 1; revision <= 5; revision++) await fixture.projects.save(rootedProject(revision, shared));
	const freeze = Object.freeze;
	let durableReferences = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'sourceId' in value && value.sourceId === shared.id
			&& 'kind' in value && value.kind === 'audio' && Object.keys(value).length === 2) durableReferences++;
		return freeze(value);
	});

	const result = await fixture.reachability.pruneProjectBindings(PROJECT_ID, []);

	assert.deepEqual(result?.durableSourceReferences, [{ kind: 'audio', sourceId: shared.id }]);
	assert.equal(durableReferences, 1);
});

test('durable and protected source checks do not build throwaway storage keys', async (context) => {
	const fixture = await createFixture(context, 'memory');
	const live = audioSource('durable-check-root');
	const protectedRoot = { kind: 'audio', sourceId: 'protected-check-root' } as const;
	await fixture.projects.save(rootedProject(1, live));
	const stringify = JSON.stringify;
	let discardedKeys = 0;
	context.mock.method(JSON, 'stringify', (...args: Parameters<typeof JSON.stringify>) => {
		const value: unknown = args[0];
		if (Array.isArray(value) && value.length === 2 && (
			value[0] === PROJECT_ID && value[1] === live.id
			|| value[0] === 'project-source-reference-validation' && value[1] === protectedRoot.sourceId
		)) discardedKeys++;
		return stringify(...args);
	});

	const result = await fixture.reachability.pruneProjectBindings(PROJECT_ID, [protectedRoot]);

	assert.deepEqual(result?.durableSourceReferences, [{ kind: 'audio', sourceId: live.id }]);
	assert.equal(discardedKeys, 0);
});

test('reachability reuses admitted protected records and still enforces the repository policy', async (context) => {
	const fixture = await createFixture(context, 'memory');
	await fixture.projects.save(rootedProject(1));
	const protectedRoots = projectProtectedLinkedOriginalSourceReferences({
		protectedLinkedOriginalSourceReferences: [
			{ kind: 'audio', sourceId: 'caller-audio' }, { kind: 'video', sourceId: 'caller-video' },
		],
	});
	assert.ok(protectedRoots);
	const source = audioSource('caller-audio');
	await seedBinding(fixture, source, 'caller_audio_0000000001');
	const ownKeys = Reflect.ownKeys;
	let repeatedChecks = 0;
	context.mock.method(Reflect, 'ownKeys', (target: object) => {
		if (protectedRoots.some((reference) => reference === target)) repeatedChecks++;
		return ownKeys(target);
	});

	assert.ok(await fixture.reachability.pruneProjectBindings(PROJECT_ID, protectedRoots));
	assert.ok(await fixture.bindings.get(PROJECT_ID, source.id));
	assert.equal(repeatedChecks, 0);
	for (const limits of [{ maximumRoots: 1 }, { managedKinds: ['audio'] as const }]) {
		const narrower = new LinkedOriginalProjectReachabilityRepository(fixture.port, limits);
		assert.equal(await narrower.pruneProjectBindings(PROJECT_ID, protectedRoots), null);
		assert.ok(await fixture.bindings.get(PROJECT_ID, source.id));
	}
});

test('binding pruning uses the durable root index directly for provisional ownership', async (context) => {
	const fixture = await createFixture(context, 'memory');
	const live = audioSource('live-provisional-root');
	await fixture.projects.save(rootedProject(1, live));
	assert.ok(await fixture.bindings.putIfCurrent(bindingInput(PROJECT_ID, live, 'live_locator_0000000001'), null));
	const keys = Map.prototype.keys;
	let duplicateRootIndexes = 0;
	context.mock.method(Map.prototype, 'keys', function (this: ReadonlyMap<unknown, unknown>) {
		if (this.get('["audio","live-provisional-root"]') || this.get('audio:live-provisional-root')) duplicateRootIndexes++;
		return keys.call(this);
	});

	assert.ok(await fixture.reachability.pruneProjectBindings(PROJECT_ID, []));

	assert.equal(duplicateRootIndexes, 0);
	assert.ok(await fixture.bindings.get(PROJECT_ID, live.id));
	assert.equal(fixture.memory.linkedOriginalProvisionalRoots.size, 0);
});

interface Fixture {
	readonly port: StorageRepositoryPort;
	readonly projects: ProjectRepository;
	readonly reachability: LinkedOriginalProjectReachabilityRepository;
	readonly bindings: LinkedOriginalRepository;
	readonly memory: EditorMemoryDatabase;
}

async function createFixture(
	context: TestContext,
	backend: 'memory' | 'indexeddb',
): Promise<Fixture> {
	const databaseName = `linked-original-reachability-${backend}-${Date.now()}-${Math.random()}`;
	const memory = getMemoryDatabase(databaseName);
	const indexedDB = backend === 'indexeddb' ? createInstrumentedIndexedDB() : null;
	const database = indexedDB
		? await openDatabase(indexedDB as unknown as IDBFactory, databaseName)
		: null;
	context.after(() => { database?.close(); });
	const port: StorageRepositoryPort = { memory, database: async () => database };
	let token = 0;
	return {
		port,
		projects: new ProjectRepository(port, 20),
		reachability: new LinkedOriginalProjectReachabilityRepository(port),
		bindings: new LinkedOriginalRepository(port, {
			now: () => new Date(NOW),
			createBindingToken: () => {
				token += 1;
				return `reachability_binding_${String(token).padStart(8, '0')}`;
			},
		}),
		memory,
	};
}

async function seedBinding(
	fixture: Fixture,
	source: TestSource,
	locatorId: string,
	projectId = PROJECT_ID,
): Promise<void> {
	const binding = await fixture.bindings.putIfCurrent(bindingInput(projectId, source, locatorId), null);
	assert.ok(binding);
	const key = linkedOriginalBindingKey(binding.projectId, binding.sourceId);
	const database = await fixture.port.database();
	if (!database) fixture.memory.linkedOriginalProvisionalRoots.delete(key);
	else await transact(
		database,
		LINKED_ORIGINAL_PROVISIONAL_ROOT_STORE_NAME,
		'readwrite',
		(stores) => request(stores[LINKED_ORIGINAL_PROVISIONAL_ROOT_STORE_NAME].delete(key)),
	);
}

function bindingInput(
	projectId: string,
	source: TestSource,
	locatorId: string,
): LinkedOriginalBindingInput {
	const shared = {
		schemaVersion: LINKED_ORIGINAL_BINDING_SCHEMA_VERSION,
		projectId,
		sourceId: String(source.id),
		storageKey: String(source.storageKey),
		locatorId,
		locatorRevision: REVISION,
		mimeType: String(source.mimeType),
		byteLength: 65_536,
		sha256: 'ab'.repeat(32),
	};
	return source.kind === 'audio' ? {
		...shared,
		kind: 'audio',
		sourceShape: {
			frameCount: Number(source.frameCount),
			channelCount: Number(source.channelCount),
			sampleRate: Number(source.sampleRate),
			originalSampleRate: Number(source.originalSampleRate),
			sampleFormat: 'float32',
			chunkFrames: Number(source.chunkFrames),
		},
	} : {
		...shared,
		kind: 'video',
		sourceShape: {
			frameCount: Number(source.sampleFrameCount),
			sampleRate: Number(source.sampleRate),
			width: Number(source.width),
			height: Number(source.height),
			frameRate: Number((source.frameRate as { num: number; den: number }).num)
				/ Number((source.frameRate as { num: number; den: number }).den),
			videoCodec: String(source.videoCodec),
			audioCodec: source.audioCodec === null ? null : String(source.audioCodec),
			hasAudio: Boolean(source.hasAudio),
		},
	};
}

function rootedProject(
	revision: number,
	audio?: TestSource,
	video?: TestSource,
): AudioEditorProjectCurrent {
	const audioClip = audio ? createAudioClip({
		id: 'audio-clip', sourceId: audio.id, durationFrames: 120, sourceDurationFrames: 120,
	}) : null;
	const videoClip = video ? createVideoClip({
		id: 'video-clip', sourceId: video.id, durationFrames: 120, sourceDurationFrames: 120,
	}) : null;
	return createCurrentAudioEditorProject({
		id: PROJECT_ID,
		title: 'Linked original reachability',
		revision,
		now: NOW,
		sources: [audio, video].filter((source): source is TestSource => source !== undefined),
		clips: [audioClip, videoClip].filter((clip): clip is NonNullable<
			typeof audioClip | typeof videoClip
		> => clip !== null),
		tracks: [
			...(audioClip ? [createAudioTrack({ id: 'audio-track', clipIds: [audioClip.id] })] : []),
			...(videoClip ? [createVideoTrack({ id: 'video-track', clipIds: [videoClip.id] })] : []),
		],
	});
}

function audioSource(id: string): TestSource {
	return createAudioSource({
		id, storageKey: `${id}-storage`, mimeType: 'audio/wav', frameCount: 120,
		channelCount: 2, sampleRate: 48_000, originalSampleRate: 48_000,
		sampleFormat: 'float32', chunkFrames: 65_536,
	}) as TestSource;
}

function videoSource(id: string): TestSource {
	return createVideoSource({
		id, storageKey: `${id}-storage`, mimeType: 'video/mp4', sampleFrameCount: 120,
		sampleRate: 48_000, width: 1_920, height: 1_080, frameRate: 30,
		videoCodec: 'h264', audioCodec: 'aac', hasAudio: true,
	}) as TestSource;
}
