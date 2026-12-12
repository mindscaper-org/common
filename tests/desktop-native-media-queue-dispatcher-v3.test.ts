/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
	acquireFramescaperNativeServicesWriterLease,
	initializeFramescaperNativeServicesDatabase,
} from '../desktop/native-services-database.ts';
import { initializeFramescaperNativeServicesDatabaseV3 } from '../desktop/native-services-database-v3.ts';
import { FramescaperNativeMediaQueueDispatcherV3 } from '../desktop/native-media-queue-dispatcher-v3.ts';
import { FramescaperNativeProjectMediaAuthority } from '../desktop/native-services-project-media-authority.ts';
import { FramescaperNativeQueueRepository } from '../desktop/native-services-queue-repository-v3.ts';
import { FramescaperNativeRootRepository } from '../desktop/native-services-root-repository.ts';
import { createNativeQueueRecordV3 } from '../src/common/editor/native-queue-record-v3.ts';
import { createFramescaperNativeRenderPlanAuthorityNativeMedia } from '../src/framescaper/editor-native-render-plan-authority.ts';
import { createFramescaperProjectUnifiedExactRenderPlanNativeMedia } from '../src/framescaper/editor-project-unified-render-plan-native-media.ts';
import { FRAMESCAPER_NATIVE_MEDIA_PROJECT_RUNTIME_PROFILE } from '../src/framescaper/editor-domain-runtime-profile.ts';
import { createFramescaperProjectNativeMedia } from '../src/framescaper/editor-project-native-media.ts';
import { deferred, remainsPending, settle } from './helpers/async-test-control.ts';
import { framescaperV20Options } from './helpers/framescaper-model-fixture.ts';

const GRANT_ID = 'f'.repeat(32);

test('repeating queue cancellation joins the executing attempt’s carrier cleanup', async () => {
	const { database, lease, queue, roots, record } = queueFixture();
	const executing = deferred<void>();
	const finishExecution = deferred<void>();
	const cleaning = deferred<void>();
	const finishCleanup = deferred<void>();
	const outcomes: string[] = [];
	let inactiveRemovals = 0;
	let now = 1;
	const dispatcher = new FramescaperNativeMediaQueueDispatcherV3({
		queue, roots, lease: () => lease, now: () => ++now,
		available: () => true, nativeMediaEnabled: () => true, capacity: availableCapacity,
		prepare: async () => ({
			execute: () => { executing.resolve(); return finishExecution.promise; },
			publish: async () => { throw new Error('Cancelled output must not publish'); },
			cleanup: (outcome) => { outcomes.push(outcome); cleaning.resolve(); return finishCleanup.promise; },
		}),
		removeInactiveCarrier: async () => { inactiveRemovals += 1; },
	});
	try {
		const dispatch = dispatcher.dispatch([record]);
		await executing.promise;
		const first = queue.control(record.jobId, { kind: 'cancel' }, lease, ++now);
		await dispatcher.control(first.record, 'cancel');
		finishExecution.resolve();
		await cleaning.promise;
		const repeat = queue.control(record.jobId, { kind: 'cancel' }, lease, ++now);
		assert.equal(repeat.idempotent, true);
		const repeated = dispatcher.control(repeat.record, 'cancel');
		assert.equal(await remainsPending(repeated), true);
		assert.equal(inactiveRemovals, 0);
		finishCleanup.resolve();
		await Promise.all([dispatch, repeated]);
		assert.deepEqual(outcomes, ['cancelled']);
	} finally {
		finishExecution.resolve();
		finishCleanup.resolve();
		await dispatcher.dispose();
		database.close();
	}
});

test('a resumed job waits for its previous attempt without blocking unrelated work', async () => {
	const { database, lease, queue, roots, record } = queueFixture();
	const unrelated = { ...record, jobId: 'cd'.repeat(20), position: 1, relativeDestination: 'other.mov' };
	let now = 1;
	let samples = 0;
	let executions = 0;
	const published: unknown[] = [];
	const executing = deferred<void>();
	const unrelatedStarted = deferred<void>();
	const sampledAfterResume = deferred<void>();
	const firstResult = deferred<string>();
	const dispatcher = new FramescaperNativeMediaQueueDispatcherV3({
		queue, roots, lease: () => lease, now: () => ++now,
		available: () => true, nativeMediaEnabled: () => true,
		capacity: () => {
			if (++samples === 2) sampledAfterResume.resolve();
			return availableCapacity();
		},
		prepare: async (job) => ({
			execute: () => {
				if (job.jobId === unrelated.jobId) {
					unrelatedStarted.resolve();
					return Promise.resolve('unrelated result');
				}
				executions += 1;
				if (executions > 1) return Promise.resolve('resumed result');
				executing.resolve();
				return firstResult.promise;
			},
			publish: async (result) => { published.push(result); },
			cleanup: async () => undefined,
		}),
		removeInactiveCarrier: async () => undefined,
	});
	try {
		const finished = dispatcher.dispatch([record]);
		await executing.promise;
		queue.control(record.jobId, { kind: 'pause' }, lease, ++now);
		await dispatcher.control(queue.read(record.jobId)!, 'pause');
		queue.control(record.jobId, { kind: 'resume' }, lease, ++now);
		await dispatcher.control(queue.read(record.jobId)!, 'resume');
		queue.enqueue(unrelated, lease, ++now);
		const both = Promise.all([finished, dispatcher.dispatch([unrelated])]);
		await sampledAfterResume.promise;
		assert.equal(await remainsPending(unrelatedStarted.promise), false);
		assert.equal(executions, 1, 'a resumed row cannot start during the old attempt');
		firstResult.resolve('stale result');
		await both;
		assert.deepEqual(published, ['unrelated result', 'resumed result']);
		assert.equal(executions, 2);
		assert.equal(queue.read(record.jobId)?.state, 'completed');
	} finally {
		firstResult.resolve('stale result');
		await dispatcher.dispose();
		database.close();
	}
});

test('cancelling native preparation during the root probe prevents project reads', async () => {
	const { database, lease, queue, roots, record } = queueFixture();
	const rootProbe = deferred<void>();
	const finishProbe = deferred<void>();
	const unexpected = async (): Promise<never> => { throw new Error('Cancelled preparation must stop.'); };
	let now = 1;
	const reads: string[] = [];
	const authority = new FramescaperNativeProjectMediaAuthority({
		project: {
			schemaFamily: 'framescaper', schemaVersion: 1,
			projectRecord: () => {
				reads.push('metadata');
				return { schemaFamily: 'framescaper', schemaVersion: 1, projectId: record.projectId,
					projectRevision: record.projectRevision, projectSha256: 'ef'.repeat(32), bodies: [] };
			},
			readProjectBundle: async () => { reads.push('bundle'); return unexpected(); },
			readBody: unexpected, materializeBody: unexpected,
		},
		watch: { projectState: () => { throw new Error('The watch port must not run.'); } },
		runtime: { available: () => true, executeV14: unexpected, executeProxyV14: unexpected },
		renderInputs: { revalidate: async () => true, inspect: unexpected, settle: async () => undefined },
		platform: 'linux',
		probeRoot: async (root) => {
			rootProbe.resolve();
			await finishProbe.promise;
			return { exists: true, directory: true, symbolicLink: false, canonicalPath: root.rootPath,
				volumeIdentity: root.volumeIdentity, directoryIdentity: root.directoryIdentity };
		},
		publicationPortFor: () => { throw new Error('The publication port must not run.'); },
		publicationFenceFor: () => { throw new Error('The publication fence must not run.'); },
	});
	const dispatcher = new FramescaperNativeMediaQueueDispatcherV3({
		queue, roots, lease: () => lease, now: () => ++now,
		available: () => true, nativeMediaEnabled: () => true, capacity: availableCapacity,
		prepare: (...args) => authority.prepare(...args),
		removeInactiveCarrier: async () => undefined,
	});
	try {
		const finished = dispatcher.dispatch([record]);
		await rootProbe.promise;
		queue.control(record.jobId, { kind: 'cancel' }, lease, ++now);
		await dispatcher.control(queue.read(record.jobId)!, 'cancel');
		finishProbe.resolve();
		await finished;
		assert.deepEqual(reads, []);
		assert.equal(queue.read(record.jobId)?.state, 'cancelled');
	} finally {
		finishProbe.resolve();
		await dispatcher.dispose();
		database.close();
	}
});

test('the queue resamples when an attempt finishes during the capacity observation', async () => {
	const { database, lease, queue, roots, record } = queueFixture();
	const next = { ...record, jobId: 'cd'.repeat(20), position: 1, relativeDestination: 'next.mov' };
	const started = deferred<void>();
	const releaseFirst = deferred<void>();
	const cleaned = deferred<void>();
	const sampled = deferred<void>();
	const releaseSample = deferred<void>();
	let samples = 0;
	let now = 1;
	queue.enqueue(next, lease, ++now);
	const dispatcher = new FramescaperNativeMediaQueueDispatcherV3({
		queue, roots, lease: () => lease, now: () => ++now,
		available: () => true, nativeMediaEnabled: () => true,
		capacity: async () => {
			const capacity = { ...availableCapacity(), configuredConcurrency: 1 };
			if (++samples !== 2) return capacity;
			sampled.resolve();
			await releaseSample.promise;
			return { ...capacity, availableCpuCores: 0 };
		},
		prepare: async (job) => ({
			execute: () => {
				if (job.jobId !== record.jobId) return Promise.resolve();
				started.resolve();
				return releaseFirst.promise;
			},
			publish: async () => undefined,
			cleanup: async () => { if (job.jobId === record.jobId) cleaned.resolve(); },
		}),
	});
	try {
		const first = dispatcher.dispatch([record]);
		await started.promise;
		const finished = Promise.all([first, dispatcher.dispatch([next])]);
		await sampled.promise;
		releaseFirst.resolve();
		await cleaned.promise;
		await settle();
		releaseSample.resolve();
		await finished;
		assert.equal(queue.read(next.jobId)?.state, 'completed');
	} finally {
		releaseFirst.resolve();
		releaseSample.resolve();
		await dispatcher.dispose();
		database.close();
	}
});

test('native queue progress persists each distinct update and ignores reports after execution', async () => {
	const { database, lease, queue, roots, record } = queueFixture();
	const publishing = deferred<void>();
	const finishPublishing = deferred<void>();
	const executing = deferred<(value: number | null) => void>();
	const finishExecuting = deferred<void>();
	let now = 1;
	const dispatcher = new FramescaperNativeMediaQueueDispatcherV3({
		queue, roots, lease: () => lease, now: () => ++now,
		available: () => true, nativeMediaEnabled: () => true,
		capacity: availableCapacity,
		prepare: async () => ({
			execute: ({ onProgress }) => { executing.resolve(onProgress); return finishExecuting.promise; },
			publish: () => { publishing.resolve(); return finishPublishing.promise; },
		}),
	});
	try {
		const complete = dispatcher.dispatch([record]);
		const progress = await executing.promise;
		progress(0.25);
		const first = queue.read(record.jobId);
		progress(0.25);
		const duplicate = queue.read(record.jobId);
		progress(0.5);
		const second = queue.read(record.jobId);
		finishExecuting.resolve();
		await publishing.promise;
		progress(0.75);
		const late = queue.read(record.jobId);
		finishPublishing.resolve();
		await complete;
		assert.equal(first?.progress, 0.25);
		assert.equal(second?.progress, 0.5);
		assert.deepEqual({ duplicateWrite: duplicate?.updatedAtMs !== first?.updatedAtMs, late: late?.progress },
			{ duplicateWrite: false, late: 0.5 });
	} finally {
		finishExecuting.resolve();
		finishPublishing.resolve();
		await dispatcher.dispose();
		database.close();
	}
});

function queueFixture() {
	const database = new DatabaseSync(':memory:');
	initializeFramescaperNativeServicesDatabase(database);
	initializeFramescaperNativeServicesDatabaseV3(database);
	const lease = acquireFramescaperNativeServicesWriterLease(database, {
		leaseId: 'lease-pause', instanceId: 'instance-pause', processId: 9, nowMs: 0,
	});
	const queue = new FramescaperNativeQueueRepository(database);
	const roots = new FramescaperNativeRootRepository(database);
	roots.authorize({
		grantId: GRANT_ID, rootPath: '/private/export-root',
		volumeIdentity: 'volume-a', directoryIdentity: 'directory-a', authorizedAtMs: 0,
	}, lease, 0);
	const profile = FRAMESCAPER_NATIVE_MEDIA_PROJECT_RUNTIME_PROFILE;
	const project = createFramescaperProjectNativeMedia(profile, framescaperV20Options());
	const plan = createFramescaperProjectUnifiedExactRenderPlanNativeMedia(
		profile, project, createFramescaperNativeRenderPlanAuthorityNativeMedia(project),
	);
	const record = createNativeQueueRecordV3({
		schemaFamily: 'framescaper', schemaVersion: 1,
		jobId: 'ab'.repeat(20), taskKind: 'encoded-export', plan,
		projectId: String(project.id), projectRevision: Number(project.revision),
		inputFingerprints: [{ sourceId: 'video-source', sha256: '12'.repeat(32) }],
		rootGrantId: GRANT_ID, relativeDestination: 'output.mov', reservations: {
			cpuCores: 1, processTreeRssBytes: 1_024, scratchBytes: 0,
			minimumFreeBytes: 0, hardwareBackend: null,
		}, position: 0, createdAtMs: 1,
	});
	queue.enqueue(record, lease, 1);
	return { database, lease, queue, roots, record };
}

function availableCapacity() {
	return {
		availableCpuCores: 4, availableProcessTreeRssBytes: 8 * 1_024 ** 3,
		availableScratchBytes: 64 * 1_024 ** 3, volumeFreeBytes: 128 * 1_024 ** 3,
		reservedFreeBytes: 0,
	};
}
