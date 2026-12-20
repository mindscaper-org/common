/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createSoundscaperMacroFileSession } from '../src/soundscaper/macro-file-session.ts';
import { createSoundscaperEditorCore } from '../src/soundscaper/editor-core.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { COPY, createMemoryEngine } from './helpers/audio-editor-controller-harness.js';

type SessionOptions = Parameters<typeof createSoundscaperMacroFileSession>[1];
type CoreOptions = Parameters<typeof createSoundscaperEditorCore>[0];

for (const failedStage of ['engine', 'store'] as const) {
	test(`temporary macro storage honors ${failedStage === 'engine' ? 'the source-retirement fence' : 'an allowed close retry'}`, async context => {
		const failure = new Error(failedStage === 'engine' ? 'The playback engine did not finish releasing its sources.'
			: 'The temporary store close did not start.');
		const engine = createMemoryEngine() as unknown as NonNullable<CoreOptions['engine']>;
		const disposeEngine = engine.dispose.bind(engine);
		if (failedStage === 'engine') context.mock.method(engine, 'dispose', async () => { throw failure; });
		const created: { controller?: ReturnType<typeof createSoundscaperEditorCore>; store?: NonNullable<CoreOptions['store']> } = {};
		let closeAttempts = 0;
		const audio = new File([Uint8Array.from(encodeWav([new Float32Array(4800).fill(.25)], { sampleRate: 48_000, float: true }))],
			'Voice.wav', { type: 'audio/wav' });
		const session = await createSoundscaperMacroFileSession({ id: 'voice', name: audio.name }, {
			createController(options) {
				const store = options.store;
				assert.ok(store);
				created.store = store;
				const close = store.close.bind(store);
				context.mock.method(store, 'close', async () => {
					closeAttempts += 1;
					if (failedStage === 'store' && closeAttempts === 1) throw failure;
					await close();
				});
				context.after(async () => { await disposeEngine(); await close(); });
				return created.controller = createSoundscaperEditorCore({ ...options, engine });
			},
			fileService: { async withReadDescriptors(_reads: unknown, _options: unknown, consume: (files: readonly File[]) => unknown) {
				return await consume([audio]);
			} } as unknown as SessionOptions['fileService'],
			copy: COPY, locale: 'en', savedMacros: [], signal: new AbortController().signal,
		});
		assert.ok(created.controller && created.store);
		assert.equal(created.controller.project?.clips[0]?.durationFrames, 4800);
		assert.equal(created.controller.canCloseStore(), true);
		await assert.rejects(session.dispose(), error => error === failure);
		assert.equal(created.controller.canCloseStore(), failedStage === 'store');
		assert.equal(created.store.getStatus().state === 'closed', failedStage === 'store');
		assert.equal(closeAttempts, failedStage === 'store' ? 2 : 0);
	});
}
