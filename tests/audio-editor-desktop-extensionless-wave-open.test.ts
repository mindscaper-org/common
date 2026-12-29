/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { appendFile, open } from 'node:fs/promises';
import test from 'node:test';
import { openDesktopWorkspaceFiles } from '../src/common/editor/ui/workspace/desktop-workspace-file-choice.ts';
import { withDesktopProjectReadDescriptor } from '../src/common/editor/ui/workspace/desktop-project-file-routing.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { sesxDesktopHardwareFixture } from './helpers/sesx-desktop-hardware-fixture.ts';
import { storedChannel } from './helpers/audio-editor-multitrack-selection-harness.js';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { deferred } from './helpers/async-test-control.ts';
import { libsndfileRifxSamples } from './helpers/libsndfile-rifx-fixture.ts';
import { createReviewedAudioCodecRuntime } from './helpers/reviewed-audio-codec-runtime.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const pcm = createFixtureSamples(4800, (index) => index % 4 < 2 ? .25 : -.125);
const wav = Uint8Array.from(encodeWav([pcm], { sampleRate: 48_000, float: true }));
type Controller = Awaited<ReturnType<typeof controllerSession>>['controller'];
type FileService = Awaited<ReturnType<typeof sesxDesktopHardwareFixture>>['fileService'];

function openFromDesktop(controller: Controller, fileService: FileService, inspect?: (descriptor: {
	readonly id: string; readonly name: unknown; readonly mimeType: unknown; readonly readProfile: unknown;
}) => void): Promise<number> {
	return openDesktopWorkspaceFiles({
		fileService,
		getProjectId: () => controller.project?.id ?? null,
		openProjectDescriptor: descriptor => {
			assert.ok(descriptor && typeof descriptor === 'object' && 'id' in descriptor && typeof descriptor.id === 'string');
			assert.ok('mimeType' in descriptor && 'name' in descriptor && 'readProfile' in descriptor);
			inspect?.({ id: descriptor.id, name: descriptor.name, mimeType: descriptor.mimeType, readProfile: descriptor.readProfile });
			return withDesktopProjectReadDescriptor(fileService, descriptor, {
				openMaterialized: file => openWorkspaceProjectFile(controller, file as File, () => assert.fail('Unexpected Scape read')),
				openScape: () => assert.fail('Selected WAVE must use the standard media importer'),
			});
		},
		importFiles: () => assert.fail('This is File Open'),
	}, 'project');
}

for (const form of ['WAVE', 'RIFX WAVE'] as const) test(`desktop File Open reads an extensionless ${form} on its selected handle and stores exact PCM`, async context => {
	const riff = form === 'WAVE';
	const selectedBytes = riff ? wav : libsndfileRifxSamples('s16');
	const selectedPcm = riff ? pcm : new Float32Array([.25, -.5, 24575 / 32768, -32767 / 32768]);
	const { controller, store } = await controllerSession(context, riff ? {} : { ffmpeg: createReviewedAudioCodecRuntime() });
	const openedPaths: string[] = [];
	const headerReads: Array<readonly [number, number, number]> = [];
	let offeredAllFiles = false;
	const extensionless = await sesxDesktopHardwareFixture(selectedBytes, selectedBytes, {
		fileName: 'Recorder take',
		onFilePicker: request => { offeredAllFiles = request.filters?.some(filter => filter.extensions.includes('*')) === true; },
		async openReadFile(path, flags, mode) {
			openedPaths.push(String(path));
			const handle = await open(path, flags, mode);
			const read = handle.read.bind(handle);
			context.mock.method(handle, 'read', async (buffer: Uint8Array, offset: number, length: number, position: number) => {
				headerReads.push([offset, length, position]);
				return await read(buffer, offset, position === 0 ? Math.min(length, 5) : length, position);
			});
			return handle;
		},
	});
	context.after(extensionless.close);
	const named = await sesxDesktopHardwareFixture(selectedBytes, selectedBytes, { fileName: 'Recorder take.wav' });
	context.after(named.close);

	for (const hardware of [extensionless, named]) {
		const before = controller.project?.id;
		const received: string[] = [];
		assert.equal(await openFromDesktop(controller, hardware.fileService, descriptor => {
			assert.equal(descriptor.mimeType, 'audio/wav');
			assert.equal(descriptor.name, hardware === extensionless ? 'Recorder take' : 'Recorder take.wav');
			assert.equal(descriptor.readProfile, 'selected-range-v1');
			received.push(descriptor.id);
		}), 1);
		const opened = clipboardProject(controller.project);
		assert.notEqual(opened.id, before);
		assert.equal(opened.title, 'Recorder take');
		const [clip] = opened.clips;
		assert.ok(clip?.kind === 'audio');
		assert.equal(clip.durationFrames, selectedPcm.length);
		assert.deepEqual(await storedChannel(store, clip.sourceId, 0), selectedPcm);
		assert.ok(hardware.requests.some(request => request.range && request.status === 206));
		assert.deepEqual(hardware.releasedReads, received);
	}
	assert.equal(offeredAllFiles, true);
	assert.equal(openedPaths.length, 1);
	assert.deepEqual(headerReads.slice(0, 2), [[0, 12, 0], [5, 7, 5]]);
});

for (const outcome of ['cancel', 'wrong signature', 'non-WAVE RIFX', 'media purpose', 'unrelated extension'] as const) {
	test(`desktop File Open with ${outcome} publishes no selected WAVE read`, async context => {
		const nonWaveRifx = outcome === 'non-WAVE RIFX';
		const wrongForm = nonWaveRifx || outcome === 'wrong signature';
		const unrelated = nonWaveRifx ? libsndfileRifxSamples('s16') : Uint8Array.from(wav);
		unrelated.set(new TextEncoder().encode(nonWaveRifx ? 'Egg!' : 'AVI '), 8);
		let opened = 0;
		let closed = 0;
		const hardware = await sesxDesktopHardwareFixture(wrongForm ? unrelated : wav, wav, {
			fileName: outcome === 'unrelated extension' ? 'Recorder take.bin' : 'Recorder take',
			cancelFilePicker: outcome === 'cancel',
			async openReadFile(path, flags, mode) {
				opened += 1;
				const handle = await open(path, flags, mode);
				const close = handle.close.bind(handle);
				context.mock.method(handle, 'close', async () => { closed += 1; await close(); });
				return handle;
			},
		});
		context.after(hardware.close);
		const picking = hardware.fileService.chooseFiles({ purpose: outcome === 'media purpose' ? 'media' : 'project' });
		if (outcome === 'cancel') assert.deepEqual(await picking, []);
		else await assert.rejects(picking, /The selected file type is not allowed/u);
		assert.deepEqual(hardware.requests, []);
		assert.deepEqual(hardware.releasedReads, []);
		assert.equal(opened, wrongForm ? 1 : 0);
		assert.equal(closed, opened);
	});
}

test('a recognized RF64 header still needs a valid full WAVE container', async context => {
	const truncated = Buffer.alloc(12, 0xff);
	truncated.write('RF64', 0);
	truncated.write('WAVE', 8);
	const hardware = await sesxDesktopHardwareFixture(Uint8Array.from(truncated), wav, { fileName: 'Incomplete take' });
	context.after(hardware.close);
	const { controller, store } = await controllerSession(context);
	await controller.actions.project.flush();
	const before = controller.project?.id;
	const projects = await store.listProjects();
	const errors: string[] = [];
	const stop = controller.subscribe(() => {
		const status = controller.getSnapshot().status;
		if (status.state === 'error') errors.push(status.message);
	});
	context.after(stop);
	let recognized = false;
	await openFromDesktop(controller, hardware.fileService, descriptor => {
		assert.equal(descriptor.mimeType, 'audio/rf64');
		recognized = true;
	});
	assert.equal(recognized, true);
	assert.ok(errors.some(message => /RF64|ds64/u.test(message)), errors.join('\n'));
	assert.equal(controller.project?.id, before);
	assert.deepEqual(await store.listProjects(), projects);
	assert.equal(hardware.releasedReads.length, 1);
});

test('desktop File Open publishes no capability when that file changes after the WAVE header read', async context => {
	const rifx = libsndfileRifxSamples('s16');
	let closed = 0;
	let mutated = false;
	const hardware = await sesxDesktopHardwareFixture(rifx, rifx, {
		fileName: 'Mutable recorder take',
		async openReadFile(path, flags, mode) {
			const handle = await open(path, flags, mode);
			const read = handle.read.bind(handle);
			const close = handle.close.bind(handle);
			context.mock.method(handle, 'read', async (buffer: Uint8Array, offset: number, length: number, position: number) => {
				const result = await read(buffer, offset, length, position);
				assert.deepEqual([position, result.bytesRead], [0, 12]);
				await appendFile(path, Uint8Array.of(0));
				mutated = true;
				return result;
			});
			context.mock.method(handle, 'close', async () => { closed += 1; await close(); });
			return handle;
		},
	});
	context.after(hardware.close);
	await assert.rejects(hardware.fileService.chooseFiles({ purpose: 'project' }),
		/The selected file changed before it could be opened\./u);
	assert.equal(mutated, true);
	assert.equal(closed, 1);
	assert.deepEqual(hardware.requests, []);
	assert.deepEqual(hardware.releasedReads, []);
});

test('desktop File Open retires the held WAVE handle if its chooser owner changes', async context => {
	const started = deferred<void>();
	const release = deferred<void>();
	let closed = 0;
	const hardware = await sesxDesktopHardwareFixture(wav, wav, {
		fileName: 'Pending recorder take',
		async openReadFile(path, flags, mode) {
			const handle = await open(path, flags, mode);
			const read = handle.read.bind(handle);
			const close = handle.close.bind(handle);
			context.mock.method(handle, 'read', async (buffer: Uint8Array, offset: number, length: number, position: number) => {
				started.resolve();
				await release.promise;
				return read(buffer, offset, length, position);
			});
			context.mock.method(handle, 'close', async () => { closed += 1; await close(); });
			return handle;
		},
	});
	context.after(hardware.close);
	const retired = assert.rejects(hardware.fileService.chooseFiles({ purpose: 'project' }), { name: 'AbortError' });
	try {
		await Promise.race([started.promise, retired.then(() => assert.fail('The selected WAVE header was never read'))]);
		hardware.replaceOwner();
		release.resolve();
		await retired;
		assert.equal(closed, 1);
		assert.deepEqual(hardware.requests, []);
		assert.deepEqual(hardware.releasedReads, []);
	} finally { release.resolve(); }
});
