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
import { FramescaperNativeQueueRepository } from '../desktop/native-services-queue-repository-v3.ts';
import { FramescaperNativeRootRepository } from '../desktop/native-services-root-repository.ts';
import { createNativeQueueRecordV3 } from '../src/common/editor/native-queue-record-v3.ts';
import { createFramescaperNativeRenderPlanAuthorityNativeMedia } from '../src/framescaper/editor-native-render-plan-authority.ts';
import { createFramescaperProjectUnifiedExactRenderPlanNativeMedia } from '../src/framescaper/editor-project-unified-render-plan-native-media.ts';
import { FRAMESCAPER_NATIVE_MEDIA_PROJECT_RUNTIME_PROFILE } from '../src/framescaper/editor-domain-runtime-profile.ts';
import { createFramescaperProjectNativeMedia } from '../src/framescaper/editor-project-native-media.ts';
import { deferred } from './helpers/async-test-control.ts';
import { framescaperV20Options } from './helpers/framescaper-model-fixture.ts';

const GRANT_ID = 'f'.repeat(32);

test('a resume racing the aborted execution waits for it instead of colliding', async () => {
	const { database, lease, queue, roots, record } = queueFixture();
	let now = 1;
	let executions = 0;
	const published: unknown[] = [];
	let started!: () => void;
	const executing = new Promise<void>((resolve) => { started = resolve; });
	let finishFirst!: (result: string) => void;
	const firstResult = new Promise<string>((resolve) => { finishFirst = resolve; });
	const dispatcher = new FramescaperNativeMediaQueueDispatcherV3({
		queue, roots, lease: () => lease, now: () => ++now,
		available: () => true, nativeMediaEnabled: () => true,
		capacity: availableCapacity,
		prepare: async () => ({
			execute: () => {
				executions += 1;
				if (executions > 1) return Promise.resolve('resumed result');
				started();
				return firstResult;
			},
			publish: async (result) => { published.push(result); },
			cleanup: async () => undefined,
		}),
		removeInactiveCarrier: async () => undefined,
	});
	const first = dispatcher.dispatch([record]);
	await executing;
	queue.control(record.jobId, { kind: 'pause' }, lease, ++now);
	await dispatcher.control(queue.read(record.jobId)!, 'pause');
	// The user resumes while a completed helper's reply is still in transit.
	queue.control(record.jobId, { kind: 'resume' }, lease, ++now);
	await dispatcher.control(queue.read(record.jobId)!, 'resume');
	finishFirst('stale result');
	await first;
	assert.deepEqual(published, ['resumed result']);
	assert.equal(executions, 2, 'the resumed row must run again after the old execution settles');
	assert.equal(queue.read(record.jobId)?.state, 'completed');
	await dispatcher.dispose();
	database.close();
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
