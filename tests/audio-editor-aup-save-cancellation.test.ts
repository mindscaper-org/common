/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Aup4ClientError, createAup4Client } from '../src/common/editor/aup4-client.js';
import type { NativeAup4Client } from '../src/common/editor/controller/document/native-project-types.ts';
import { formatFileFailureMessage } from '../src/common/editor/format-file-failure.ts';
import { isExpectedWorkspaceCancellation } from '../src/common/editor/ui/workspace/scape-open-decision-continuation.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { deferred } from './helpers/async-test-control.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

for (const generation of ['aup3', 'aup4'] as const) test(`switching projects cancels pending ${generation} export without workspace error feedback`, { timeout: 15_000 }, async context => {
	const planned = deferred<void>();
	const operations: string[] = [];
	const workerReplies: Readonly<Record<string, unknown>> = {
		initialize: { opfs: false }, create: { backend: 'memory' }, 'begin-snapshot': { snapshotId: 'staged' },
	};
	const worker = Object.assign(new EventTarget(), {
		postMessage({ id, type }: Readonly<{ id: string; type: string }>) {
			operations.push(type);
			if (type === 'cancel') return;
			if (type === 'append-snapshot-source') { planned.resolve(); return; }
			const result = workerReplies[type] ?? true;
			queueMicrotask(() => { worker.dispatchEvent(new MessageEvent('message', { data: { id, result } })); });
		},
	});
	const client = createAup4Client({ worker: worker as unknown as Worker });
	const { controller } = await controllerSession(context, { aup4Client: client as unknown as NativeAup4Client });
	const wav = Uint8Array.from(encodeWav([new Float32Array(4800).fill(.25)], { sampleRate: 48_000, float: true }));
	await controller.actions.project.importFiles([new File([wav], 'Import.wav', { type: 'audio/wav' })]);
	const sourceProject = controller.project?.id;
	assert.ok(sourceProject);
	const save = generation === 'aup3' ? controller.actions.project.saveAup3 : controller.actions.project.saveAup4;
	const outcome = save({ useFileSystemAccess: false }).then(value => ({ value }), (error: unknown) => ({ error }));
	await planned.promise;
	await controller.actions.project.create({ title: 'Other project' });
	assert.notEqual(controller.project?.id, sourceProject);
	const result = await outcome;
	assert.ok('error' in result && result.error instanceof Aup4ClientError);
	assert.equal(result.error.code, 'ABORTED');
	assert.equal(result.error.name, 'AbortError');
	assert.equal(isExpectedWorkspaceCancellation(result.error), true);
	assert.equal(formatFileFailureMessage(result.error), undefined);
	assert.ok(operations.includes('abort-snapshot'));
	assert.ok(operations.includes('delete'));
	assert.equal(operations.includes('export'), false);
});
