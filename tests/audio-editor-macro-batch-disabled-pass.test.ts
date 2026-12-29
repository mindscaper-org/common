/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { runMacroFileBatch } from '../src/common/editor/controller/effects/macro-file-batch-service.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { createMacroCommandStep } from '../src/common/editor/macro-command-steps.ts';
import { streamWavBlobPcm } from '../src/common/editor/wav-import.js';
import { encodeWav } from '../src/common/editor/wav.js';
import { createSoundscaperEditorCore } from '../src/soundscaper/editor-core.ts';
import { createSoundscaperMacroFileSession } from '../src/soundscaper/macro-file-session.ts';
import { COPY } from './helpers/audio-editor-controller-harness.js';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const pcm = createFixtureSamples(4800, (index) => index % 4 < 2 ? .125 : -.25);
const audio = new File([Uint8Array.from(encodeWav([pcm], { sampleRate: 48_000, float: true }))],
	'Voice.wav', { type: 'audio/wav' });

test('a deliberately disabled batch pass exports through the ordinary planned destination', async context => {
	const backend = createNodeWebAudioEngineFactory(context);
	const saved: Blob[] = [];
	const targets: string[] = [];
	let refuseOutput = false;
	let refuseCleanup = false;
	const retiredAfterRetry: string[] = [];
	const baseFiles = createAudioEditorFileService({ bridge: null });
	const fileService = { ...baseFiles,
		async withReadDescriptors(_reads: unknown, _options: unknown, consume: (files: readonly File[]) => unknown) {
			return await consume([audio]);
		},
		async prepareBatchSaveTarget(_batch: string, index: number) {
			targets.push(String(index));
			return { id: 'output', name: 'Voice-processed.wav' };
		},
		async releaseSaveTarget() {},
		async prepareSave() { return { mode: 'blob', fileName: 'Voice-processed.wav', target: { id: 'output' } }; },
		async saveFile(request: Readonly<{ blob?: Blob }>) {
			assert.ok(request.blob instanceof Blob);
			if (refuseOutput) throw new Error('The output device is unavailable.');
			saved.push(request.blob);
			return { method: 'download', fileName: 'Voice-processed.wav', size: request.blob.size };
		},
	} as unknown as Parameters<typeof createSoundscaperMacroFileSession>[1]['fileService'];

	const disabled = { id: 'bypass', name: 'Bypass', effects: [{ type: 'audacity-invert', enabled: false }] };
	const run = (macro: Readonly<{ name: string; effects: readonly Readonly<Record<string, unknown>>[] }>) => runMacroFileBatch({
		listSavedMacros: () => [disabled],
		createSession(input, signal) {
			return createSoundscaperMacroFileSession(input, {
				fileService, savedMacros: [disabled], signal, copy: COPY, locale: 'en',
				createController: options => {
					if (refuseCleanup) {
						const store = options.store;
						assert.ok(store);
						const close = store.close.bind(store);
						let firstAttempt = true;
						context.mock.method(store, 'close', async () => {
							if (firstAttempt) {
								firstAttempt = false;
								throw new Error('Temporary session cleanup is unavailable.');
							}
							await close();
							retiredAfterRetry.push(store.getStatus().state);
						});
					}
					return createSoundscaperEditorCore({ ...options, engineFactory: backend.createEngine });
				},
			});
		},
	}, { macro: { kind: 'steps', ...macro }, format: 'wav', signal: new AbortController().signal,
		items: [{ input: { id: 'voice', name: audio.name }, target: { batchId: 'approved-folder', index: 0, name: 'Voice-processed.wav' } }],
	});

	const reference = (macro: string) => createMacroCommandStep('Audacity41Step', { params: { step: { macro } } });
	await assert.rejects(run({ name: 'Broken reference', effects: [reference('Unknown')] }), /referenced macro "Unknown"/u);
	assert.deepEqual(targets, []);
	assert.deepEqual(await run(disabled), [{ name: 'Voice.wav', status: 'completed' }]);
	assert.deepEqual(await run({ name: 'Nested bypass', effects: [reference(disabled.name)] }),
		[{ name: 'Voice.wav', status: 'completed' }]);
	assert.deepEqual(await run({ name: 'Select all only', effects: [createMacroCommandStep('SelectAll')] }),
		[{ name: 'Voice.wav', status: 'completed' }]);
	assert.deepEqual(targets, ['0', '0', '0']);
	assert.equal(saved.length, 3);
	assert.deepEqual(await pcmOf(saved[0]!), await pcmOf(saved[1]!));
	assert.deepEqual(await pcmOf(saved[0]!), await pcmOf(saved[2]!));
	refuseCleanup = true;
	const cleanupMessage = 'Temporary session cleanup is unavailable.';
	assert.deepEqual(await run(disabled), [{ name: 'Voice.wav', status: 'completed', cleanupMessage }]);
	assert.equal(saved.length, 4);
	assert.deepEqual(await pcmOf(saved[0]!), await pcmOf(saved[3]!));
	refuseOutput = true;
	const failed = await run(disabled);
	assert.equal(failed[0]?.status, 'failed');
	assert.match(failed[0]?.message ?? '', /output device is unavailable/iu);
	assert.equal(failed[0]?.cleanupMessage, cleanupMessage);
	assert.deepEqual(targets, ['0', '0', '0', '0', '0']);
	assert.equal(saved.length, 4);
	assert.deepEqual(retiredAfterRetry, ['closed', 'closed']);
	refuseCleanup = false;
	for (const effects of [[], [{ type: 'missing', enabled: true }], [{ type: 'missing', enabled: false }]]) {
		const absent = await run({ name: 'Unavailable program', effects });
		assert.equal(absent[0]?.status, 'failed');
	}
	assert.deepEqual(targets, ['0', '0', '0', '0', '0']);
});

async function pcmOf(blob: Blob): Promise<readonly number[][]> {
	const channels: number[][] = [];
	await streamWavBlobPcm(blob, {
		onChunk(source: readonly Float32Array[]) {
			for (const [channel, samples] of source.entries()) {
				(channels[channel] ??= []).push(...samples);
			}
		},
	});
	assert.equal(channels.length, 2);
	for (const channel of channels) assert.equal(channel.length, pcm.length);
	return channels;
}
