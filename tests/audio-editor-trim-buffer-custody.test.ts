/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { storedChunkProviderStorageKey } from '../src/common/editor/controller/source/source-audio.ts';
import { resolveClipSource } from '../src/common/editor/engine/clip-schedule-plan.ts';
import { createMemoryEngine } from './helpers/audio-editor-controller-harness.js';
import { deferred, settle, waitFor } from './helpers/async-test-control.ts';
import { freeFormatMp3Fixture } from './helpers/ordinary-cover-mp3-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

test('Trim and Undo use the current physical PCM while an older provider read is pending', async context => {
	const frames = 4800;
	const cut = 2400;
	const release = deferred<void>();
	let held = 0;
	let returned = 0;
	let importedKey: string | undefined;
	let decoded = false;
	const seen: Array<{ key: string; buffer: number | undefined; provider: number | undefined; sample: number | undefined; start: number }> = [];
	const providers: (string | undefined)[] = [];
	const file = freeFormatMp3Fixture();
	const engine = { ...createMemoryEngine(),
		async decodeAudioData(bytes: ArrayBuffer) {
			assert.deepEqual(Buffer.from(bytes), Buffer.from(await file.arrayBuffer()));
			decoded = true;
			const buffer = (await this.getAudioContext()).createBuffer(1, frames, 48_000);
			buffer.getChannelData(0).fill(.125, 0, cut);
			buffer.getChannelData(0).fill(.5, cut);
			return buffer;
		},
		setChunkSources(chunkSources: ReadonlyMap<string, unknown>) {
			providers.push(storedChunkProviderStorageKey(chunkSources.values().next().value));
		},
		async applyProject(project: Parameters<typeof resolveClipSource>[1], buffers: Parameters<typeof resolveClipSource>[2],
			options: Readonly<{ chunkSources: NonNullable<Parameters<typeof resolveClipSource>[4]> }>) {
			const clip = project.clips?.[0], source = project.sources?.[0];
			if (!clip || !source) return;
			assert.ok('storageKey' in source && typeof source.storageKey === 'string');
			const resolved = resolveClipSource(clip, project, buffers, null, options.chunkSources);
			const chunk = await resolved.chunkSource?.readStorageChunk(0);
			const samples = (chunk && 'channels' in chunk ? chunk.channels : chunk)?.[0];
			const start = Number(clip.sourceStartFrame);
			seen.push({ key: source.storageKey, start, buffer: resolved.buffer?.getChannelData(0)[0],
				provider: samples?.[0], sample: resolved.buffer ? resolved.buffer.getChannelData(0)[start] : samples?.[start] });
		},
	};
	type Options = NonNullable<Parameters<typeof controllerSession>[1]>;
	const { controller, store } = await controllerSession(context, { engine: engine as unknown as Options['engine'] });
	const metadata = store.getSourceMetadata.bind(store);
	context.mock.method(store, 'getSourceMetadata', async (key: string) => {
		const caller = new Error().stack ?? '';
		const result = await metadata(key);
		if (result && (importedKey === undefined || importedKey === key) && caller.includes('ensureProjectSourcesAvailable')) {
			held += 1;
			await release.promise;
			returned += 1;
		}
		return result;
	});
	try {
		await controller.actions.project.importFiles([file], { destination: 'timeline' });
		assert.ok(decoded);
		const imported = controller.project;
		assert.ok(imported);
		assert.equal(imported.clips.length, 1);
		importedKey = imported.sources[0]?.storageKey;
		assert.ok(importedKey);
		await waitFor(() => held > 0, 'old provider metadata read to begin');
		assert.ok(!providers.includes(importedKey));
		controller.actions.edit.splitAt(cut);
		const left = controller.project?.clips.find(clip => clip.kind === 'audio' && clip.sourceStartFrame === 0);
		assert.ok(left);
		assert.equal(controller.project?.clips.length, 2);
		controller.actions.timeline.selectClip(left.id);
		controller.actions.edit.deleteLeaveGap();
		assert.equal(controller.project?.clips.length, 1);
		const remaining = controller.project?.clips[0];
		assert.ok(remaining?.kind === 'audio');
		assert.equal(remaining.sourceStartFrame, cut);
		const result = await controller.actions.media.trim();
		assert.equal(result?.run.sources[0]?.outcome, 'trimmed');
		const changed = controller.project?.sources[0]?.storageKey;
		assert.ok(changed && changed !== importedKey);
		await waitFor(() => seen.some(entry => entry.key === changed), 'the trimmed playback handoff');
		const trimmed = seen.find(entry => entry.key === changed);
		assert.deepEqual(trimmed, { key: changed, start: 0, buffer: undefined, provider: .5, sample: .5 });
		release.resolve();
		await waitFor(() => returned === held, 'old provider reads returning');
		await settle(3);
		assert.equal(providers.at(-1), changed, 'stale metadata cannot replace the trim provider');
		await controller.actions.edit.undo();
		assert.equal(controller.project?.sources[0]?.storageKey, importedKey);
	} finally { release.resolve(); }
	await waitFor(() => seen.some(entry => entry.key === importedKey && entry.start === cut), 'original handoff after Undo');
	assert.equal(seen.filter(entry => entry.key === importedKey).at(-1)?.sample, .5);
});
