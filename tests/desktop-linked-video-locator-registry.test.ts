/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { lstat, mkdtemp, open, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LinkedOriginalRegistryUnavailableError } from '../src/common/editor/storage/linked-original-registry-unavailable.ts';
import { deferred } from './helpers/async-test-control.ts';

import {
	FileDesktopLinkedVideoLocatorRegistry,
	type PersistedLinkedVideoLocator,
} from '../desktop/linked-video-locator-registry.ts';
import {
	DesktopLinkedVideoLocatorStore,
	type DesktopLinkedVideoReadCapabilityStore,
} from '../desktop/linked-video-locator-store.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

test('file locator registry atomically persists a private closed v2 document', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-registry-');
	const registryPath = join(root, 'private', 'linked-video-locators-v1.json');
	const targetPath = join(root, 'selected.mp4');
	await writeFile(targetPath, 'persistent video');
	const registry = new FileDesktopLinkedVideoLocatorRegistry(registryPath, {
		randomBytes: () => new Uint8Array(16).fill(7),
	});
	assert.deepEqual(await registry.read(), []);
	const entry = await persistedLocator(targetPath, 'a', 'b');

	await registry.write([entry]);
	const metadata = await lstat(registryPath);
	assert.equal(metadata.isFile(), true);
	assert.equal(metadata.isSymbolicLink(), false);
	assert.equal(metadata.mode & 0o777, 0o600);
	const document = JSON.parse(await readFile(registryPath, 'utf8')) as Record<string, unknown>;
	assert.deepEqual(Object.keys(document), ['schemaVersion', 'entries']);
	assert.equal(document.schemaVersion, 2);
	assert.deepEqual(document.entries, [entry]);
	assert.deepEqual(await registry.read(), [entry]);
	assert.equal(Object.isFrozen(await registry.read()), true);

	await registry.write([]);
	assert.deepEqual(JSON.parse(await readFile(registryPath, 'utf8')), { schemaVersion: 2, entries: [] });
	assert.deepEqual(await registry.read(), []);
	assert.equal((await stat(targetPath)).isFile(), true, 'forgetting metadata never deletes the external file');
});

test('registry publication retries directory sync without allocating a second locator', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-registry-sync-retry-');
	const targetPath = join(root, 'selected.mp4');
	await writeFile(targetPath, 'video fixture');
	let syncCalls = 0;
	const registry = new FileDesktopLinkedVideoLocatorRegistry(join(root, 'registry.json'), {
		async syncParentDirectory() {
			syncCalls += 1;
			if (syncCalls === 1) throw new Error('injected transient directory sync failure');
		},
	});
	const reports: unknown[] = [];
	const store = new DesktopLinkedVideoLocatorStore({
		readCapabilities: readCapabilities(),
		registry,
		reportDirectorySyncFailure: (failure) => { reports.push(failure); },
	});
	context.after(async () => { await store.dispose(); });

	const locator = await store.registerPath(targetPath, {
		owner: {}, mimeType: 'video/mp4', displayName: 'selected.mp4',
	});
	assert.equal(syncCalls, 2);
	assert.deepEqual(reports, []);
	assert.deepEqual((await registry.read()).map((entry) => entry.locatorId), [locator.locatorId]);
});

test('registration, release and scoped cleanup keep the published metadata when directory sync keeps failing', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-registry-visible-');
	const registryPath = join(root, 'registry.json');
	const paths = [join(root, 'released.wav'), join(root, 'retained.wav'), join(root, 'orphan.mp4')] as const;
	await Promise.all(paths.map((path) => writeFile(path, 'external fixture body')));
	const failure = new Error('injected directory sync failure');
	const reports: AggregateError[] = [];
	let syncCalls = 0;
	const registry = new FileDesktopLinkedVideoLocatorRegistry(registryPath, {
		async syncParentDirectory() { syncCalls += 1; throw failure; },
	});
	const owner = {};
	const createStore = () => new DesktopLinkedVideoLocatorStore({
		readCapabilities: readCapabilities(),
		registry,
		reportDirectorySyncFailure: (error) => { reports.push(error); },
	});
	const first = createStore();
	const reopened = createStore();
	context.after(async () => { await Promise.all([first.dispose(), reopened.dispose()]); });
	const audio = { kind: 'audio' as const, owner, mimeType: 'audio/wav' };
	const released = await first.registerPath(paths[0], { ...audio, displayName: 'released.wav' });
	const retained = await first.registerPath(paths[1], { ...audio, displayName: 'retained.wav' });
	const orphan = await first.registerPath(paths[2], { owner, mimeType: 'video/mp4', displayName: 'orphan.mp4' });
	const exactRelease = { owner, expectedKind: 'audio' as const, expectedRevision: released.locatorRevision };

	assert.equal(await first.release(released.locatorId, exactRelease), true);
	await assert.rejects(first.load(released.locatorId, exactRelease), { name: 'InvalidStateError' });
	assert.equal(await first.release(released.locatorId, exactRelease), false);
	await first.dispose();

	assert.equal(await reopened.reconcileStartup([], { owner, kind: 'video' }), 1);
	assert.equal(await reopened.reconcileStartup([], { owner, kind: 'video' }), 0);
	await assert.rejects(reopened.load(orphan.locatorId, {
		owner, expectedRevision: orphan.locatorRevision,
	}), { name: 'InvalidStateError' });
	assert.ok(await reopened.load(retained.locatorId, {
		owner, expectedKind: 'audio', expectedRevision: retained.locatorRevision,
	}));
	assert.deepEqual((await registry.read()).map((entry) => entry.locatorId), [retained.locatorId]);
	assert.equal(syncCalls, 10);
	assert.equal(reports.length, 5);
	assert.deepEqual(reports.map((report) => report.errors), createFixtureArray(5, () => [failure, failure]));
	assert.deepEqual(await Promise.all(paths.map((path) => readFile(path, 'utf8'))),
		createFixtureArray(3, () => 'external fixture body'));
});

test('registry staging uses a fresh name after a collision and never removes the occupied file', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-registry-stage-');
	const registryPath = join(root, 'registry.json');
	const occupied = `${registryPath}.${'07'.repeat(16)}.tmp`;
	await writeFile(occupied, 'another writer owns this file');
	let tokenCalls = 0;
	const registry = new FileDesktopLinkedVideoLocatorRegistry(registryPath, {
		randomBytes: () => new Uint8Array(16).fill(7 + tokenCalls++),
	});

	await registry.write([]);
	assert.equal(tokenCalls, 2);
	assert.deepEqual(await registry.read(), []);
	assert.equal(await readFile(occupied, 'utf8'), 'another writer owns this file');
});

test('registry staging leaves an occupied file intact when the collision retry also fails', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-registry-stage-exhausted-');
	const registryPath = join(root, 'registry.json');
	const occupied = `${registryPath}.${'07'.repeat(16)}.tmp`;
	await writeFile(occupied, 'another writer owns this file');
	const registry = new FileDesktopLinkedVideoLocatorRegistry(registryPath, {
		randomBytes: () => new Uint8Array(16).fill(7),
	});

	await assert.rejects(registry.write([]), { code: 'EEXIST' });
	assert.equal(await readFile(occupied, 'utf8'), 'another writer owns this file');
});

test('a failed release compensation keeps the last published metadata after owner revocation', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-registry-compensate-');
	const registryPath = join(root, 'registry.json');
	const path = join(root, 'selected.mp4');
	await writeFile(path, 'video fixture');
	const file = new FileDesktopLinkedVideoLocatorRegistry(registryPath);
	const existing = await persistedLocator(path, 'a', 'b');
	await file.write([existing]);
	const owner = {};
	let writes = 0;
	const compensationStarted = deferred<void>();
	const failCompensation = deferred<void>();
	const store = new DesktopLinkedVideoLocatorStore({
		readCapabilities: readCapabilities(),
		registry: {
			read: () => file.read(),
			async write(entries) {
				writes += 1;
				if (writes > 1) {
					compensationStarted.resolve();
					await failCompensation.promise;
					throw new Error('injected compensation failure before rename');
				}
				await file.write(entries);
				store.revokeOwner(owner);
			},
		},
	});
	context.after(async () => { await store.dispose(); });

	const result = assert.rejects(store.release(existing.locatorId, {
		owner, expectedRevision: existing.locatorRevision,
	}), (error: unknown) => error instanceof AggregateError
		&& error.errors.some((cause: unknown) => cause instanceof Error && /compensation failure/iu.test(cause.message)));
	await compensationStarted.promise;
	try {
		await assert.rejects(store.load(existing.locatorId, {
			owner: {}, expectedRevision: existing.locatorRevision,
		}), { name: 'InvalidStateError' });
	} finally {
		failCompensation.resolve();
		await result;
	}
	assert.equal(writes, 2);
	assert.deepEqual(await file.read(), []);
	await assert.rejects(store.load(existing.locatorId, {
		owner: {}, expectedRevision: existing.locatorRevision,
	}), { name: 'InvalidStateError' });
});

test('file locator registry rejects symbolic, malformed, open, and duplicate state', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-registry-invalid-');
	const registryPath = join(root, 'registry.json');
	const targetPath = join(root, 'selected.mp4');
	await writeFile(targetPath, 'video');
	const entry = await persistedLocator(targetPath, 'c', 'd');
	const registry = new FileDesktopLinkedVideoLocatorRegistry(registryPath);

	for (const document of [
		'{',
		JSON.stringify({ schemaVersion: 3, entries: [] }),
		JSON.stringify({ schemaVersion: 1, entries: [], extra: true }),
		JSON.stringify({ schemaVersion: 1, entries: [{ ...entry, path: 'relative.mp4' }] }),
		JSON.stringify({ schemaVersion: 1, entries: [entry, entry] }),
	]) {
		await writeFile(registryPath, document);
		await assert.rejects(registry.read(), /JSON|schema|unsupported|path|duplicate/iu);
	}

	const actualPath = join(root, 'actual.json');
	await writeFile(actualPath, JSON.stringify({ schemaVersion: 1, entries: [] }));
	await rm(registryPath, { force: true });
	await symlink(actualPath, registryPath);
	await assert.rejects(registry.read(), /regular non-symbolic/iu);
});

test('registry admission retries a same-length replacement and reads the stable revision', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-registry-replaced-');
	const registryPath = join(root, 'registry.json');
	const replacementPath = join(root, 'replacement.json');
	const targetPath = join(root, 'selected.mp4');
	await writeFile(targetPath, 'persistent video');
	const current = await persistedLocator(targetPath, 'a', 'b');
	const replacement = await persistedLocator(targetPath, 'a', 'c');
	await new FileDesktopLinkedVideoLocatorRegistry(registryPath).write([current]);
	await new FileDesktopLinkedVideoLocatorRegistry(replacementPath).write([replacement]);
	assert.equal((await stat(registryPath)).size, (await stat(replacementPath)).size);

	let opens = 0;
	const registry = new FileDesktopLinkedVideoLocatorRegistry(registryPath, {
		async openReadFile(path, flags) {
			opens += 1;
			if (opens === 1) await rename(replacementPath, registryPath);
			return open(path, flags);
		},
	});
	assert.deepEqual(await registry.read(), [replacement]);
	assert.equal(opens, 2, 'the replacement must be admitted from a fresh file snapshot');
});

test('continually changing registry data stays intact when the bounded retry runs out', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-registry-unstable-');
	const registryPath = join(root, 'registry.json');
	const targetPath = join(root, 'selected.mp4');
	await writeFile(targetPath, 'persistent video');
	const versions = await Promise.all(['b', 'c', 'd'].map((revision) => persistedLocator(targetPath, 'a', revision)));
	const writer = new FileDesktopLinkedVideoLocatorRegistry(registryPath);
	await writer.write([versions[0]]);

	let opens = 0;
	const registry = new FileDesktopLinkedVideoLocatorRegistry(registryPath, {
		async openReadFile(path, flags) {
			opens += 1;
			const next = versions[opens];
			assert.ok(next, 'the registry retried beyond its bound');
			await writer.write([next]);
			return open(path, flags);
		},
	});
	await assert.rejects(registry.read(), /changed while it was read/iu);
	assert.equal(opens, 2);
	assert.deepEqual(await writer.read(), [versions[2]]);
});

test('unreadable linked locators recover in the same store after the registry is repaired', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-registry-recovery-');
	const registryPath = join(root, 'registry.json');
	const targetPath = join(root, 'selected.mp4');
	await writeFile(targetPath, 'persistent video');
	const saved = await persistedLocator(targetPath, 'a', 'b');
	const registry = new FileDesktopLinkedVideoLocatorRegistry(registryPath);
	const future = JSON.stringify({ schemaVersion: 3, entries: [saved] });
	await writeFile(registryPath, future);
	const reads = readCapabilities();
	const store = new DesktopLinkedVideoLocatorStore({ readCapabilities: reads, registry });
	const owner = {};
	const reference = { locatorId: saved.locatorId, locatorRevision: saved.locatorRevision };
	const selection = { owner, displayName: saved.name, mimeType: saved.mimeType };
	const load = () => store.load(saved.locatorId, { owner, expectedRevision: saved.locatorRevision });

	await assert.rejects(store.reconcileStartup([], { owner }), /schema/iu);
	await assert.rejects(store.registerPath(targetPath, selection), /schema/iu);
	await assert.rejects(load(), (error) => error instanceof LinkedOriginalRegistryUnavailableError
		&& error.cause instanceof RangeError && /schema/iu.test(error.cause.message));
	assert.equal(reads.registrations, 0);
	assert.equal(await readFile(registryPath, 'utf8'), future);

	await registry.write([saved]);
	const [loaded, removed] = await Promise.all([load(), store.reconcileStartup([reference], { owner })]);
	assert.equal(loaded?.locatorRevision, saved.locatorRevision);
	assert.equal(reads.registrations, 1);
	assert.equal(removed, 0);
	assert.deepEqual(await registry.read(), [saved]);
	await store.dispose();
});

test('registry retry discards an inventory that failed admission partway through', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-inventory-retry-');
	const targetPath = join(root, 'selected.mp4');
	await writeFile(targetPath, 'persistent video');
	const saved = await persistedLocator(targetPath, 'a', 'b');
	const excess = await persistedLocator(targetPath, 'c', 'd');
	const registry = new FileDesktopLinkedVideoLocatorRegistry(join(root, 'registry.json'));
	await registry.write([saved, excess]);
	const reads = readCapabilities();
	const store = new DesktopLinkedVideoLocatorStore({ readCapabilities: reads, registry, maximumCount: 1 });
	await assert.rejects(store.ready(), /admission/iu);
	await registry.write([saved]);
	const loaded = await store.load(saved.locatorId, { owner: {}, expectedRevision: saved.locatorRevision });
	assert.equal(loaded?.locatorRevision, saved.locatorRevision);
	assert.deepEqual(await registry.read(), [saved]);
	await store.dispose();
});

test('a sparse locator inventory cannot publish values before a retry', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-sparse-inventory-');
	const targetPath = join(root, 'selected.mp4');
	await writeFile(targetPath, 'persistent video');
	const saved = await persistedLocator(targetPath, 'a', 'b');
	let records = new Array<PersistedLinkedVideoLocator>(2);
	records[0] = saved;
	const store = new DesktopLinkedVideoLocatorStore({
		readCapabilities: readCapabilities(),
		registry: { read: () => records, write() { assert.fail('reading cannot write the registry'); } },
	});
	await assert.rejects(store.ready(), /locator must be an object/iu);
	records = [saved];
	const loaded = await store.load(saved.locatorId, { owner: {}, expectedRevision: saved.locatorRevision });
	assert.equal(loaded?.locatorRevision, saved.locatorRevision);
	assert.equal(await store.dispose(), 1);
});

test('disposing linked locators does not start or require a successful registry read', async () => {
	let reads = 0;
	const registry = {
		read() { reads += 1; throw new Error('registry unavailable'); },
		write() { assert.fail('shutdown cannot publish registry state'); },
	};
	const createStore = () => new DesktopLinkedVideoLocatorStore({ readCapabilities: readCapabilities(), registry });
	assert.equal(await createStore().dispose(), 0);
	assert.equal(reads, 0);
	const store = createStore();
	await assert.rejects(store.ready(), /registry unavailable/iu);
	assert.equal(await store.dispose(), 0);
	assert.equal(reads, 1);
});

test('linked-video locator grants survive store restart and release only registry metadata', async (context) => {
	const root = await temporaryRoot(context, 'soundscaper-linked-registry-restart-');
	const registryPath = join(root, 'state', 'linked-video-locators-v1.json');
	const targetPath = join(root, 'selected.webm');
	await writeFile(targetPath, 'restart video');
	const registry = () => new FileDesktopLinkedVideoLocatorRegistry(registryPath);
	const firstReads = readCapabilities();
	const first = new DesktopLinkedVideoLocatorStore({
		readCapabilities: firstReads,
		registry: registry(),
		randomBytes: deterministicTokens(),
	});
	const initialOwner = {};
	const locator = await first.registerPath(targetPath, {
		owner: initialOwner,
		mimeType: 'video/webm',
		displayName: 'selected.webm',
	});
	first.revokeOwner(initialOwner);
	await first.dispose();

	const secondReads = readCapabilities();
	const second = new DesktopLinkedVideoLocatorStore({
		readCapabilities: secondReads,
		registry: registry(),
	});
	const nextOwner = {};
	const loaded = await second.load(locator.locatorId, {
		owner: nextOwner,
		expectedRevision: locator.locatorRevision,
	});
	assert.ok(loaded);
	assert.equal(loaded.locatorRevision, locator.locatorRevision);
	assert.equal(secondReads.registrations, 1);
	assert.equal(await second.release(locator.locatorId, {
		owner: nextOwner, expectedRevision: locator.locatorRevision,
	}), true);
	assert.equal((await stat(targetPath)).isFile(), true);
	await second.dispose();

	const thirdReads = readCapabilities();
	const third = new DesktopLinkedVideoLocatorStore({
		readCapabilities: thirdReads,
		registry: registry(),
	});
	await assert.rejects(third.load(locator.locatorId, {
		owner: {},
		expectedRevision: locator.locatorRevision,
	}), { name: 'InvalidStateError' });
	assert.equal(thirdReads.registrations, 0, 'a released grant cannot publish a read capability');
	assert.deepEqual(await registry().read(), []);
	assert.equal(await readFile(targetPath, 'utf8'), 'restart video');
	await third.dispose();
});

async function temporaryRoot(
	context: test.TestContext,
	prefix: string,
): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	context.after(async () => { await rm(root, { recursive: true, force: true }); });
	return root;
}

async function persistedLocator(
	path: string,
	locatorByte: string,
	revisionByte: string,
): Promise<Readonly<PersistedLinkedVideoLocator>> {
	const metadata = await stat(path);
	return Object.freeze({
		kind: 'video',
		locatorId: locatorByte.repeat(64),
		locatorRevision: revisionByte.repeat(64),
		path,
		name: 'selected.mp4',
		size: metadata.size,
		mimeType: 'video/mp4',
		lastModified: Math.max(0, Math.trunc(metadata.mtimeMs)),
		identity: Object.freeze({
			dev: metadata.dev,
			ino: metadata.ino,
			size: metadata.size,
			mtimeMs: metadata.mtimeMs,
			ctimeMs: metadata.ctimeMs,
		}),
	});
}

function readCapabilities(): DesktopLinkedVideoReadCapabilityStore & { registrations: number } {
	let registrations = 0;
	return {
		get registrations() { return registrations; },
		async registerMaterializedPath(path, options) {
			registrations += 1;
			const metadata = await stat(path);
			return Object.freeze({
				id: 'e'.repeat(64),
				url: `soundscaper-app://bundle/read/${'e'.repeat(64)}`,
				name: options.displayName,
				size: metadata.size,
				mimeType: options.mimeType,
				readProfile: 'materialized-v1',
				lastModified: Math.max(0, Math.trunc(metadata.mtimeMs)),
			});
		},
		async registerLinkedOriginalRangePath(path, options) {
			const metadata = await stat(path);
			return Object.freeze({
				id: 'f'.repeat(64),
				url: `soundscaper-app://bundle/read/${'f'.repeat(64)}`,
				name: options.displayName,
				size: metadata.size,
				mimeType: options.mimeType,
				readProfile: 'linked-video-range-v1',
				lastModified: Math.max(0, Math.trunc(metadata.mtimeMs)),
			});
		},
		async release() { return true; },
	};
}

function deterministicTokens(): (size: number) => Uint8Array {
	let value = 0;
	return (size) => new Uint8Array(size).fill(++value);
}
