/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createMacroCommandService } from '../src/common/editor/controller/effects/internal/macro/macro-command-service.ts';
import { createMacroCommandStep } from '../src/common/editor/macro-command-steps.ts';

test('Audacity cloud steps use saved IDs and the cancellable project action', async () => {
	const requests: unknown[] = [];
	const service = createMacroCommandService({
		getActions: () => ({ cloudProject: {
			openCloudAudio: (id: string, signal: AbortSignal) => {
				assert.ok(signal instanceof AbortSignal);
				requests.push(['audio', id]);
			},
			openCloudProject: (id: string, snapshot: string | null, signal: AbortSignal) => {
				assert.ok(signal instanceof AbortSignal);
				requests.push(['project', id, snapshot]);
			},
		} }),
		getProject: () => ({ tracks: [] }), projectSampleRate: () => 48000, timelineDurationFrames: () => 0,
		setExactSelection: () => undefined,
	});
	const projectId = 'c41b27d3-d0a7-48f0-a4e0-b83ddbccdd91';
	const snapshotId = '40afc79b-d57d-4432-83d6-b691cdcc6f61';
	for (const step of [
		{ command: 'command://project/open-cloud-audio-file', params: { audioId: '512' } },
		{ command: 'command://project/open-cloud', params: { projectId, snapshotId } },
		{ command: 'command://project/open-cloud', params: { projectId, snapshotId: '' } },
	]) {
		assert.equal(await service.validateNativeStep(step), true);
		await service.runMacroCommand(createMacroCommandStep('Audacity41Step', { params: { step } }));
	}
	assert.deepEqual(requests, [['audio', '512'], ['project', projectId, snapshotId], ['project', projectId, null]]);
	assert.equal(await service.validateNativeStep({ command: 'command://project/open-cloud-audio-file', params: {
		audioId: 'https://storage.example/file.wav',
	} }), false);
});
