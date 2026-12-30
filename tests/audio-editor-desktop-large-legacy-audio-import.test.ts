/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openAsBlob, readFileSync } from 'node:fs';
import { open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createDesktopAudioCodecRuntime } from '../src/common/editor/desktop-audio-codec-runtime.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { createAudioMetadataId3Tag } from '../src/common/editor/id3-metadata.js';
import { DESKTOP_LINKED_ORIGINAL_RANGE_MAXIMUM_BYTES } from '../src/common/editor/storage/desktop-linked-original-range-reader.ts';
import { openDesktopWorkspaceFiles } from '../src/common/editor/ui/workspace/desktop-workspace-file-choice.ts';
import { deferred } from './helpers/async-test-control.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { assertPcmChannelsEqual } from './helpers/assert-pcm-samples.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { installLegacyAudioTestWorker } from './helpers/legacy-audio-test-worker.ts';
import { nativeMpegLayerOneFixture } from './helpers/native-mpeg-layer-one-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { captureTestProperty } from './helpers/test-property-override.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';
import { allocateTestTempDirectory } from './helpers/test-temp-directory.ts';

const PADDING_BYTES = 32 * 1024 ** 2;

async function installStorage(context: TestContext, available: boolean) {
	const path = await allocateTestTempDirectory('soundscaper-import-');
	const restoreNavigator = captureTestProperty(globalThis, 'navigator');
	let outputPath: string | null = null;
	const removal = deferred<void>();
	const directory = {
		async *entries() { /* No abandoned output is present at startup. */ },
		async getFileHandle(name: string) {
			assert.equal(outputPath, null);
			const file = join(path, name);
			outputPath = file;
			return {
				getFile: () => openAsBlob(file),
				async createWritable() {
					const writer = await open(file, 'wx');
					return {
						async write({ position, data }: { position: number; data: Uint8Array }) {
							assert.ok(data.byteLength <= DESKTOP_LINKED_ORIGINAL_RANGE_MAXIMUM_BYTES);
							await writer.write(data, 0, data.byteLength, position);
						},
						close: () => writer.close(), abort: () => writer.close(),
					};
				},
			};
		},
		async removeEntry(name: string) { await rm(join(path, name)); removal.resolve(); },
	};
	Object.defineProperty(globalThis, 'navigator', { configurable: true, value: available ? {
		storage: { getDirectory: () => ({ getDirectoryHandle: () => directory }) },
	} : {} });
	context.after(async () => {
		restoreNavigator();
		await rm(path, { recursive: true, force: true });
	});
	return { outputPath: () => outputPath, removed: removal.promise };
}

for (const available of [true, false]) test(`desktop Import handles a valid large legacy MPEG selection with temporary storage ${available}`, { timeout: 15_000 }, async context => {
	const { file, channels } = nativeMpegLayerOneFixture();
	const storage = await installStorage(context, available);
	const tag = Uint8Array.from(createAudioMetadataId3Tag({ title: 'Layer One Original' }));
	const tagSize = tag.length - 10 + PADDING_BYTES;
	for (let index = 0; index < 4; index++) tag[6 + index] = (tagSize >>> ((3 - index) * 7)) & 127;
	const original = new Blob([tag, new Uint8Array(PADDING_BYTES), file]);
	const digest = createHash('sha256').update(new Uint8Array(await original.arrayBuffer())).digest('hex');
	const id = 'a'.repeat(64);
	const descriptor = { id, name: file.name, size: original.size, lastModified: 0, mimeType: 'audio/mpeg',
		readProfile: 'selected-range-v1', url: `soundscaper-app://bundle/_desktop/read/selected-range-v1/${id}/${file.name}` };
	const released: string[] = [];
	const fileService = createAudioEditorFileService({ bridge: {
		async chooseFiles(choice: unknown) { assert.deepEqual(choice, { purpose: 'audio', multiple: true }); return [descriptor]; },
		async releaseRead(id: string) { released.push(id); return true; },
	}, fetch: async (_url: string, init: RequestInit) => {
		const match = /^bytes=(\d+)-(\d+)$/u.exec(new Headers(init.headers).get('Range') ?? '');
		assert.ok(match);
		const start = Number(match[1]), end = Number(match[2]) + 1;
		assert.ok(end - start <= DESKTOP_LINKED_ORIGINAL_RANGE_MAXIMUM_BYTES);
		return new Response(original.slice(start, end), { status: 206, headers: {
			'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end - 1}/${original.size}`,
			'Content-Length': String(end - start), 'Content-Type': 'audio/mpeg',
		} });
	} });
	const codec = createDesktopAudioCodecRuntime({
		execute() { assert.fail('The existing legacy profile owns MPEG Layer I.'); }, cancel() { return false; },
	});
	type Options = NonNullable<Parameters<typeof controllerSession>[1]>;
	const { controller, store } = await controllerSession(context, { ffmpeg: codec as unknown as Options['ffmpeg'] });
	let offset = 0;
	const terminated = installLegacyAudioTestWorker(context, (request) => {
		if (request.type === 'open') {
			const path = storage.outputPath();
			assert.ok(path && request.input instanceof Blob);
			assert.equal(request.input.size, original.size);
			assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), digest);
			assert.equal(request.format, 'mpeg-audio');
			return { type: 'opened', sampleRate: 32_000, channelCount: channels.length, frameCount: channels[0]!.length };
		}
		const frames = Math.min(channels[0]!.length - offset, 16_384);
		if (!frames) return { type: 'end' };
		const pcm = createFixtureSamples(frames * channels.length, (index) => channels[index % channels.length]![offset + Math.floor(index / channels.length)]!);
		offset += frames;
		return { type: 'pcm', pcm };
	}, { restoreOnTerminate: true });
	const load = () => openDesktopWorkspaceFiles({ getProjectId: () => controller.project?.id ?? null,
		fileService, importFiles: (files, options) => controller.actions.project.importFiles(files, options) }, 'audio', true);
	assert.equal(await load(), 1);
	const status = controller.getSnapshot().status;
	if (available) {
		assert.equal(status.state, 'success', status.message);
		const source = clipboardProject(controller.project).sources[0];
		assert.ok(source?.kind === 'audio');
		assert.deepEqual([source.sampleRate, source.channelCount, source.frameCount], [32_000, 2, 18_816]);
		assertPcmChannelsEqual(await readCustodyPcm(store, source), channels);
		assert.equal(terminated(), 1);
		const staged = storage.outputPath();
		assert.ok(staged);
		await storage.removed;
		await assert.rejects(readFile(staged), { code: 'ENOENT' });
	} else {
		assert.equal(status.state, 'error');
		assert.match(status.message, /large .*audio imports require temporary file storage/iu);
		assert.equal(clipboardProject(controller.project).sources.length, 0);
		assert.equal(terminated(), 0);
	}
	assert.deepEqual(released, [id]);
});
