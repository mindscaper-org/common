/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	HELPER_HEARTBEAT_INTERVAL_MS, type HelperCancelledMessage, type HelperJobMessage,
	type HelperProcessMessage, type HelperResultMessage,
} from '../desktop/helper-contract.ts';
import { createNativeHelperWorker } from '../desktop/native-helper-process.js';
import { deferred } from './helpers/async-test-control.ts';

const CANCELLED_JOB_ID = 'a'.repeat(40);
const NEXT_JOB_ID = 'b'.repeat(40);

function scanJob(jobId: string): HelperJobMessage {
	return {
		contractVersion: 1, type: 'job', jobId, kind: 'plugin-scan', jobContractVersion: 1,
		grant: { rootPath: '/plug-ins', format: 'clap', identity: { dev: 1, ino: 2 } },
		resourcePolicy: {
			maximumInputBytes: 1, maximumJobDurationMs: 30_000, maximumRssBytes: 1_024 ** 3,
			allowNetwork: false, allowChildProcesses: false, allowOutputFiles: false,
		},
	};
}

test('a cold scanner reports liveness during authentication and never starts a cancelled scan', { timeout: 1_000 }, async (context) => {
	const ready = deferred<(request: Pick<HelperJobMessage, 'jobId'>) => {
		completion: Promise<unknown>;
		cancel: () => Promise<void>;
	}>();
	const cancelled = deferred<HelperCancelledMessage>();
	const completed = deferred<HelperResultMessage>();
	const posted: HelperProcessMessage[] = [];
	const scanned: string[] = [];
	const timer = setInterval(() => undefined, 60_000).unref();
	context.after(() => clearInterval(timer));
	let heartbeat: () => void = () => assert.fail('The scanner did not install its heartbeat');
	const worker = createNativeHelperWorker({
		role: 'plugin-scanner',
		post: (message: HelperProcessMessage) => {
			posted.push(message);
			if (message.type === 'cancelled') cancelled.resolve(message);
			if (message.type === 'result') completed.resolve(message);
		},
		initializeJobRunner: () => ready.promise,
		heartbeatIntervalMs: HELPER_HEARTBEAT_INTERVAL_MS,
		setIntervalImpl: ((callback: () => void) => {
			heartbeat = callback;
			return timer;
		}) as unknown as typeof setInterval,
	});
	context.after(() => worker.dispose());
	assert.deepEqual(posted.map(({ type }) => type), ['hello']);
	worker.handleMessage(scanJob(CANCELLED_JOB_ID));
	heartbeat();
	assert.deepEqual(posted.at(-1), { contractVersion: 1, type: 'heartbeat', jobId: CANCELLED_JOB_ID });
	worker.handleMessage({ contractVersion: 1, type: 'cancel', jobId: CANCELLED_JOB_ID });
	assert.equal((await cancelled.promise).jobId, CANCELLED_JOB_ID);

	worker.handleMessage(scanJob(NEXT_JOB_ID));
	heartbeat();
	assert.deepEqual(posted.at(-1), { contractVersion: 1, type: 'heartbeat', jobId: NEXT_JOB_ID });
	assert.equal(scanned.length, 0);
	const result = { format: 'clap', status: 'scanned', entries: [], detail: '' };
	ready.resolve(({ jobId }) => {
		scanned.push(jobId);
		return { completion: Promise.resolve(result), cancel: async () => undefined };
	});
	assert.deepEqual(await completed.promise, { contractVersion: 1, type: 'result', jobId: NEXT_JOB_ID, result });
	assert.deepEqual(scanned, [NEXT_JOB_ID]);
});
