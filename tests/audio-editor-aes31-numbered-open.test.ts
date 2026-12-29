/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { readAdlPackage } from '../src/common/editor/aes31-package.ts';
import { streamWavBlobPcm } from '../src/common/editor/wav-import.js';
import { storedChannel } from './helpers/audio-editor-multitrack-selection-harness.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

test('ordinary File Open restores the exact WAV and authored cut from a numbered AES31 download', async context => {
	type Options = NonNullable<Parameters<typeof controllerSession>[1]>;
	const saved: File[] = [];
	const files = createAudioEditorFileService({ bridge: null });
	const { controller, store } = await controllerSession(context, {
		fileService: { ...files,
			async prepareSave() { return { mode: 'blob', target: { browserDownload: true } }; },
			async saveFile(request: Readonly<{ blob?: Blob; suggestedName?: string }>) {
				assert.ok(request.blob instanceof Blob);
				saved.push(new File([request.blob], request.suggestedName ?? 'Programme.adl.zip', { type: 'application/zip' }));
				return { method: 'download', fileName: saved.at(-1)!.name, size: request.blob.size };
			},
		} as unknown as Options['fileService'],
	});
	const pcm = createFixtureSamples(4800, (index) => index % 4 < 2 ? .25 : -.125);
	const file = new File([Uint8Array.from(encodeWav([pcm], { sampleRate: 48_000, float: true }))], 'Voice.wav', { type: 'audio/wav' });
	await controller.actions.project.importFiles([file], { destination: 'timeline', timelineStartFrame: 7 });
	assert.ok(await controller.actions.export.exportAdl());
	const [archive] = saved;
	assert.ok(archive);
	assert.match(archive.name, /\.adl\.zip$/iu);
	const duplicate = new File([archive], archive.name.replace(/\.zip$/iu, ' (1).zip'), { type: archive.type });
	const unexpected = () => assert.fail('AES31 must enter its existing package reader');
	const wav = (await readAdlPackage(archive)).media[0]?.blob;
	assert.ok(wav);
	const exported = new Float32Array(pcm.length);
	let written = 0;
	await streamWavBlobPcm(wav, { onChunk(channels: readonly Float32Array[]) {
		const channel = channels[0]!;
		exported.set(channel, written);
		written += channel.length;
	} });
	assert.equal(written, pcm.length);
	assert.ok(exported.every((sample, index) => Math.abs(sample - pcm[index]!) <= 2 / (2 ** 23)));
	for (const selected of [duplicate, archive]) {
		const before = controller.project?.id;
		await openWorkspaceProjectFile(controller, selected, unexpected);
		const project = clipboardProject(controller.project);
		assert.notEqual(project.id, before);
		const [clip] = project.clips;
		assert.ok(clip?.kind === 'audio');
		assert.equal(clip.timelineStartFrame, 7);
		assert.equal(clip.durationFrames, pcm.length);
		assert.deepEqual(await storedChannel(store, clip.sourceId, 0), exported);
	}
});
