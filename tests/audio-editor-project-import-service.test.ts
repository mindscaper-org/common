/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	createProjectImportService,
	type ProjectImportRuntime,
} from './helpers/project-import-runtime-fixture.ts';
import {
	createProjectImportService as createProductionProjectImportService,
	type ProjectImportServiceRuntimeLoader,
} from '../src/common/editor/controller/import/internal/project-import-service.ts';
import { BrowserFileStorageError, WebFileLoadLimitError } from '../src/common/editor/web-file-limit-failure.ts';
import { createFixture, file } from './audio-editor-project-import-service-fixture.ts';
import { deferred, waitForEvent } from './helpers/async-test-control.ts';

function createRuntime(): ProjectImportRuntime {
	const callable = () => undefined;
	return new Proxy<Record<string, unknown>>({}, {
		get(target, name) {
			if (Object.hasOwn(target, name)) return target[name as keyof typeof target];
			if (name === 'copy') return { timelineFramesFinite: 'Frames must be finite.' };
			if (name === 'getProject') return () => ({ tracks: [], sources: [] });
			return callable;
		},
	}) as ProjectImportRuntime;
}

for (const legacy of [false, true]) test(`a retired ${legacy ? 'legacy project' : 'media'} batch leaves the new project status and remaining files alone`, async () => {
	const fixture = createFixture();
	const decoding = deferred<void>();
	if (legacy) fixture.options.legacyDecodeGate = decoding.promise;
	else fixture.options.decodeGate = decoding.promise;
	const service = createProjectImportService(fixture.runtime);
	const first = legacy ? file('held.aup', 'application/octet-stream') : file('held.mp3', 'audio/mpeg');
	const importing = service.importFiles([first, file('next.mp4', 'video/mp4')]);
	await waitForEvent(fixture.calls, legacy ? 'legacy-decode-started' : 'decode-started');
	fixture.setProject({ id: 'replacement', tracks: [], sources: [] });
	fixture.runtime.setStatus('New project ready');
	decoding.resolve();
	const result = await importing;

	assert.deepEqual(fixture.statuses.at(-1), ['New project ready', undefined]);
	assert.deepEqual(fixture.calls.filter(call => call.startsWith('error:')), []);
	assert.deepEqual(fixture.placements, []);
	assert.deepEqual(fixture.commands, []);
	assert.equal(fixture.runtime.state.importing, false);
	assert.deepEqual(result, { cancelled: true });
});

test('a late Audacity decoder progress update cannot replace the new project status', async () => {
	const fixture = createFixture();
	const decoding = deferred<void>();
	fixture.options.legacyDecodeGate = decoding.promise;
	fixture.options.legacyProgressAfterGate = 0.75;
	const importing = createProjectImportService(fixture.runtime).importFile(file('session.aup', 'application/octet-stream'));
	await waitForEvent(fixture.calls, 'legacy-decode-started');
	fixture.setProject({ id: 'replacement', tracks: [], sources: [] });
	fixture.runtime.setStatus('New project ready');
	decoding.resolve();
	await assert.rejects(importing, /project changed during Audacity project import/iu);

	assert.deepEqual(fixture.statuses.at(-1), ['New project ready', undefined]);
	assert.deepEqual(fixture.commands, []);
});

test('cancelling the legacy Audacity step in a batch leaves no import failure or loose media', async () => {
	const fixture = createFixture();
	const decoding = deferred<void>();
	fixture.options.legacyDecodeGate = decoding.promise;
	const cancellation = new AbortController();
	const importing = createProjectImportService(fixture.runtime).importFiles([
		file('held.aup', 'application/octet-stream'), file('next.mp4', 'video/mp4'),
	], { signal: cancellation.signal });
	await waitForEvent(fixture.calls, 'legacy-decode-started');
	cancellation.abort();
	decoding.resolve();
	assert.deepEqual(await importing, { cancelled: true });
	assert.deepEqual(fixture.calls.filter(call => call.startsWith('error:')), []);
	assert.deepEqual(fixture.placements, []);
	assert.deepEqual(fixture.commands, []);
	assert.deepEqual(fixture.statuses.at(-1), ['', undefined]);
	assert.equal(fixture.runtime.state.importing, false);
});

test('project import options resolve automatic destinations deterministically', () => {
	const service = createProjectImportService(createRuntime());
	assert.deepEqual(service.normalizeImportOptions({ projectBinVisible: true }), {
		destination: 'project-bin',
		trackId: null,
		timelineStartFrame: 0,
	});
	assert.deepEqual(service.normalizeImportOptions({
		destination: 'timeline',
		trackId: 'track-1',
		timelineStartFrame: 12.6,
		linkedVideoLocatorId: 'locator_0000000000000001',
		linkedVideoLocatorRevision: 'revision_0000000000000001',
	}), {
		destination: 'timeline',
		trackId: 'track-1',
		timelineStartFrame: 13,
		linkedVideoLocatorId: 'locator_0000000000000001',
		linkedVideoLocatorRevision: 'revision_0000000000000001',
	});
});

test('project import options reject unsupported destinations and non-finite frames', () => {
	const service = createProjectImportService(createRuntime());
	assert.throws(() => service.normalizeImportOptions({ destination: 'library' }), /Unsupported audio import destination/u);
	assert.throws(() => service.normalizeImportTimelineStartFrame(Number.POSITIVE_INFINITY), /Frames must be finite/u);
	for (const linkedVideoLocatorId of ['', '/tmp/movie.mp4', 'https://example.test/movie.mp4', ['locator_0000000000000001']]) {
		assert.throws(
			() => service.normalizeImportOptions({
				linkedVideoLocatorId,
				linkedVideoLocatorRevision: 'revision_0000000000000001',
			}),
			/opaque linked video locator/iu,
		);
	}
	assert.throws(
		() => service.normalizeImportOptions({ linkedVideoLocatorId: 'locator_0000000000000001' }),
		/locator and revision.*together/iu,
	);
});

test('project import execution loads once while option normalization stays synchronous', async () => {
	let loads = 0;
	let creations = 0;
	const importFilesCalls: unknown[][] = [];
	const replacementReceipts: string[] = [];
	const replacementSignal = new AbortController().signal;
	type RuntimeModule = Awaited<ReturnType<ProjectImportServiceRuntimeLoader>>;
	let resolveRuntime: (module: RuntimeModule) => void = () => {
		throw new Error('The runtime loader promise was not initialized.');
	};
	const runtimePromise = new Promise<RuntimeModule>((resolve) => { resolveRuntime = resolve; });
	const service = createProductionProjectImportService(
		createRuntime() as unknown as Parameters<typeof createProductionProjectImportService>[0],
		() => {
		loads += 1;
		return runtimePromise;
		},
	);

	assert.deepEqual(service.normalizeImportOptions({ projectBinVisible: true }), {
		destination: 'project-bin', trackId: null, timelineStartFrame: 0,
	});
	assert.equal(loads, 0);
	const first = service.importFiles(['first.wav']);
	const second = service.importFiles(['second.wav']);
	const replacement = service.importReplacementFile('replacement.wav', replacementSignal, ({ clipId }) => {
		replacementReceipts.push(clipId);
	});
	resolveRuntime({
		createProjectImportServiceRuntime: () => {
			creations += 1;
			return {
				importFile: async (...args: unknown[]) => args,
				importFiles: async (...args: unknown[]) => { importFilesCalls.push(args); },
				importReplacementFile: async (file, signal, assertCurrent, onImported) => {
					assert.equal(file, 'replacement.wav');
					assert.equal(signal, replacementSignal);
					assertCurrent();
					const result = { clipId: 'staged' };
					onImported(result);
					return result;
				},
				normalizeImportOptions: () => Object.freeze({
					destination: 'timeline' as const,
					trackId: null,
					timelineStartFrame: 0,
				}),
				normalizeImportTimelineStartFrame: (value: unknown) => Number(value),
			};
		},
	});

	assert.deepEqual(await Promise.all([first, second]), [undefined, undefined]);
	assert.deepEqual(await replacement, { clipId: 'staged' });
	assert.deepEqual(replacementReceipts, ['staged']);
	assert.deepEqual(importFilesCalls.map(([files]) => files), [['first.wav'], ['second.wav']]);
	assert.deepEqual(importFilesCalls.map(([, , initialStatusHandled]) => initialStatusHandled), [true, true]);
	assert.equal(loads, 1);
	assert.equal(creations, 1);
});

for (const kind of ['audio', 'video'] as const) test(`retiring a linked ${kind} import during first-use loading releases its unused locator`, async () => {
	const ready = deferred<Awaited<ReturnType<ProjectImportServiceRuntimeLoader>>>();
	const fixture = createFixture();
	const locator = { locatorId: 'locator_0000000000000001', locatorRevision: 'revision_0000000000000001' };
	const releases: unknown[] = [];
	let admissions = 0;
	const runtime = {
		...fixture.runtime,
		store: { ...fixture.runtime.store,
			async releaseLinkedOriginalLocator(reference: unknown) { releases.push(reference); return true; },
			async releaseLinkedVideoOriginalLocator(reference: unknown) { releases.push(reference); return true; },
		},
	};
	const loader: ProjectImportServiceRuntimeLoader = async () => ready.promise;
	const service = createProductionProjectImportService(runtime as unknown as Parameters<typeof createProductionProjectImportService>[0], loader);
	const options = kind === 'audio'
		? { linkedAudioLocatorId: locator.locatorId, linkedAudioLocatorRevision: locator.locatorRevision }
		: { linkedVideoLocatorId: locator.locatorId, linkedVideoLocatorRevision: locator.locatorRevision };
	const input = kind === 'audio'
		? new File([], 'source.wav', { type: 'audio/wav' })
		: new File([], 'source.mp4', { type: 'video/mp4' });
	const importing = service.importFiles([input], { ...options, destination: 'project-bin' });
	fixture.setProject({ id: 'replacement', tracks: [], sources: [] });
	const runtimeModule = await import('../src/common/editor/controller/import/internal/project-import-service-runtime.ts');
	ready.resolve({
		createProjectImportServiceRuntime: args => ({
			...runtimeModule.createProjectImportServiceRuntime(args),
			importFiles: async () => { admissions++; return undefined; },
		}),
	});

	await assert.rejects(importing, /project changed during audio import/iu);
	assert.equal(admissions, 0);
	assert.deepEqual(releases, [kind === 'audio' ? { ...locator, kind } : locator]);
});

test('batch import surfaces a browser storage limit after preserving the failure summary', async () => {
	const failure = new BrowserFileStorageError('OPFS media write', new Error('disk refused'));
	const reported: unknown[] = [];
	const statuses: unknown[] = [];
	const runtime = createRuntime() as Record<string, unknown>;
	runtime.state = { importing: false };
	runtime.isLegacyAupFile = () => false;
	runtime.isAudioEditorVideoFile = () => true;
	runtime.importVideoFile = async () => { throw failure; };
	runtime.handleError = (error: unknown) => { reported.push(error); };
	runtime.setStatus = (message: unknown) => { statuses.push(message); };
	runtime.taskProgress = { begin: () => null };
	runtime.copy = { importing: 'Importing', importSummary: '{successes} succeeded, {failures} failed', timelineFramesFinite: 'Frames must be finite.' };
	const service = createProjectImportService(runtime as ProjectImportRuntime);

	await assert.rejects(service.importFiles([new File([], 'movie.mp4', { type: 'video/mp4' })]),
		(error: unknown) => error instanceof WebFileLoadLimitError
			&& error.cause instanceof AggregateError && error.cause.errors[0] === failure);
	assert.deepEqual(reported, [failure]);
	assert.match(String(statuses.at(-1)), /1 failed/u);
	assert.equal((runtime.state as { importing: boolean }).importing, false);
});

test('a linked video locator is refused and released for non-video imports', async () => {
	const released: unknown[] = [];
	const runtime = createRuntime() as Record<string, unknown>;
	runtime.isLegacyAupFile = () => false;
	runtime.isAudioEditorVideoFile = () => false;
	runtime.store = {
		async releaseLinkedVideoOriginalLocator(reference: unknown) { released.push(reference); return true; },
	};
	const service = createProjectImportService(runtime as ProjectImportRuntime);
	await assert.rejects(
		service.importFile({ name: 'audio.wav', size: 1 }, {
			linkedVideoLocatorId: 'locator_0000000000000001',
			linkedVideoLocatorRevision: 'revision_0000000000000001',
		}),
		/only be used for a video import/iu,
	);
	assert.deepEqual(released, [{
		locatorId: 'locator_0000000000000001',
		locatorRevision: 'revision_0000000000000001',
	}]);
});

test('already-normalized default placement remains implicit when routed to video import', async () => {
	const runtime = createRuntime() as Record<string, unknown>;
	runtime.isLegacyAupFile = () => false;
	runtime.isAudioEditorVideoFile = () => true;
	runtime.importVideoFile = async (_file: unknown, options: unknown) => options;
	const service = createProjectImportService(runtime as ProjectImportRuntime);
	const options = service.normalizeImportOptions({ destination: 'project-bin' });
	assert.equal(options.timelineStartExplicit, false);
	assert.equal(Object.keys(options).includes('timelineStartExplicit'), false);
	const routed = await service.importFile(
		new File([], 'movie.mp4', { type: 'video/mp4' }),
		options,
	);
	assert.equal(routed.destination, options.destination);
	assert.equal(routed.trackId, options.trackId);
	assert.equal(routed.timelineStartFrame, options.timelineStartFrame);
	assert.equal(routed.sourceProvenance.classification, 'imported');
	assert.equal(routed.timelineStartExplicit, false);
	assert.equal(Object.keys(routed).includes('timelineStartExplicit'), false);
});

test('normalization cleanup requires an exact valid locator reference', async () => {
	const released: unknown[] = [];
	const runtime = createRuntime() as Record<string, unknown>;
	runtime.store = {
		async releaseLinkedVideoOriginalLocator(reference: unknown) { released.push(reference); return true; },
	};
	const service = createProjectImportService(runtime as ProjectImportRuntime);
	await assert.rejects(
		service.importFile({ name: 'movie.mp4' }, {
			destination: 'invalid',
			linkedVideoLocatorId: 'locator_0000000000000001',
			linkedVideoLocatorRevision: 'revision_0000000000000001',
		}),
		/Unsupported audio import destination/u,
	);
	await assert.rejects(
		service.importFile({ name: 'movie.mp4' }, {
			linkedVideoLocatorId: 'locator_0000000000000001',
			linkedVideoLocatorRevision: 'bad',
		}),
		/locator and revision.*together/iu,
	);
	await assert.rejects(
		service.importFile({ name: 'movie.mp4' }, {
			destination: 'invalid', linkedVideoLocatorId: 'locator_0000000000000001',
		}),
		/Unsupported audio import destination/u,
	);
	let getterCalls = 0;
	const accessorOptions = { destination: 'invalid', linkedVideoLocatorId: 'locator_0000000000000001' };
	Object.defineProperty(accessorOptions, 'linkedVideoLocatorRevision', {
		enumerable: true, get() { getterCalls += 1; return 'revision_0000000000000001'; },
	});
	await assert.rejects(service.importFile({ name: 'movie.mp4' }, accessorOptions), /Unsupported audio import destination/u);
	assert.equal(getterCalls, 0);
	assert.deepEqual(released, [{
		locatorId: 'locator_0000000000000001',
		locatorRevision: 'revision_0000000000000001',
	}]);
});

test('normalization cleanup routes linked audio through the kind-aware locator port', async () => {
	const released: unknown[] = [];
	const runtime = createRuntime() as Record<string, unknown>;
	runtime.store = {
		async releaseLinkedOriginalLocator(reference: unknown) { released.push(reference); return true; },
	};
	const service = createProjectImportService(runtime as ProjectImportRuntime);
	await assert.rejects(service.importFile({ name: 'recording.wav' }, {
		destination: 'invalid',
		linkedAudioLocatorId: 'locator_0000000000000001',
		linkedAudioLocatorRevision: 'revision_0000000000000001',
	}), /Unsupported audio import destination/u);
	assert.deepEqual(released, [{
		kind: 'audio',
		locatorId: 'locator_0000000000000001',
		locatorRevision: 'revision_0000000000000001',
	}]);
});

test('empty, blocked, and multi-file linked imports release their unused locator', async () => {
	for (const [files, blocked] of [
		[[], false],
		[[{ name: 'movie.mp4' }], true],
		[[{ name: 'one.mp4' }, { name: 'two.mp4' }], false],
	] as const) {
		const released: unknown[] = [];
		const runtime = createRuntime() as Record<string, unknown>;
		runtime.editingBlocked = () => blocked;
		runtime.isAudioEditorVideoFile = () => true;
		runtime.handleError = () => undefined;
		runtime.store = {
			async releaseLinkedVideoOriginalLocator(reference: unknown) { released.push(reference); return true; },
		};
		const service = createProjectImportService(runtime as ProjectImportRuntime);
		await service.importFiles(files, {
			linkedVideoLocatorId: 'locator_0000000000000001',
			linkedVideoLocatorRevision: 'revision_0000000000000001',
		});
		assert.deepEqual(released, [{
			locatorId: 'locator_0000000000000001',
			locatorRevision: 'revision_0000000000000001',
		}]);
	}
});
