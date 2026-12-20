/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isOfflineInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { isDispositionReport } from '../src/common/editor/delivery-report.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { sesxDesktopHardwareFixture } from './helpers/sesx-desktop-hardware-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const session = `<sesx><session sampleRate="48000" audioChannelType="stereo"><tracks><audioTrack>
<audioClip fileID="Stereo.wav" name="Edit without a locator" startPoint="480" endPoint="488" sourceInPoint="2" sourceOutPoint="10"/>
<audioClip fileID="voice" name="Valid edit" startPoint="720" endPoint="724" sourceInPoint="3" sourceOutPoint="7"/>
</audioTrack></tracks></session><files>
<file id="Stereo.wav"/><file id="voice" absolutePath="C:/Recorded/Voice.wav"/>
</files></sesx>`;

function audio(name: string, value: number) {
	return new File([Uint8Array.from(encodeWav([new Float32Array(12).fill(value)], { sampleRate: 48_000, float: true }))],
		name, { type: 'audio/wav' });
}

for (const desktop of [false, true]) {
	test(`${desktop ? 'desktop' : 'browser'} SESX File Open keeps a pathless media row offline without claiming audio named for its ID`, async context => {
		const unrelated = audio('Stereo.wav', .25);
		const authored = audio('Voice.wav', -.5);
		const hardware = desktop ? await sesxDesktopHardwareFixture(session, new Uint8Array(await unrelated.arrayBuffer()), {
			extraFiles: [{ path: authored.name, bytes: new Uint8Array(await authored.arrayBuffer()) }],
		}) : null;
		if (hardware) context.after(hardware.close);
		const { controller, store } = await controllerSession(context, {
			adaptAudacityProject: importSoundscaperAudacityProject,
			...(hardware ? { fileService: hardware.fileService } : {}),
		});
		const missingNames: string[][] = [];
		const claimed: File[] = [];
		if (hardware) {
			const choices = await hardware.fileService.chooseFiles({ purpose: 'project', multiple: false });
			assert.equal(choices.length, 1);
			await hardware.fileService.withReadDescriptors(choices, {}, async (files: readonly File[]) => {
				const file = files[0];
				assert.ok(file);
				await openWorkspaceProjectFile(controller, file, () => assert.fail('Unexpected Scape open'));
			});
			assert.ok(hardware.requests.some(request => request.url.endsWith('/Voice.wav')));
			assert.equal(hardware.requests.some(request => request.url.endsWith('/Stereo.wav')), false);
			assert.equal(hardware.releasedSessions.length, 1);
		} else {
			const file = new File([session], 'Selection.sesx');
			await openWorkspaceProjectFile(controller, file, () => assert.fail('Unexpected Scape open'), undefined, undefined, {
				mediaFiles: [unrelated, authored],
				onCompanion: companion => claimed.push(companion),
				requestBrowserMedia: async request => {
					missingNames.push([...request.missingNames]);
					return { kind: 'offline' };
				},
			});
			assert.deepEqual(missingNames, [['Edit without a locator']]);
			assert.deepEqual(claimed, [authored]);
		}
		const project: unknown = controller.project;
		assert.ok(validateSoundscaperProject(project));
		assert.deepEqual(project.clips.map(({ timelineStartFrame, durationFrames, sourceStartFrame, sourceDurationFrames }) =>
			[timelineStartFrame, durationFrames, sourceStartFrame, sourceDurationFrames]), [[480, 8, 2, 8], [720, 4, 3, 4]]);
		const offline = project.sources.find(source => source.id === project.clips[0]?.sourceId);
		const online = project.sources.find(source => source.id === project.clips[1]?.sourceId);
		assert.ok(offline && isOfflineInterchangeAudioSource(offline));
		assert.deepEqual(offline.opaqueExtensions['soundscaper.interchange'], {
			format: 'sesx', mediaId: 'Stereo.wav', path: null, offline: true, noAuthoredLocator: true, channelMapStatus: 'implicit',
		});
		assert.equal(await store.getSourceMetadata(offline.storageKey), null);
		assert.ok(online);
		assert.deepEqual((await store.readSourceChunk(online.storageKey, 0))?.channels[0], new Float32Array(12).fill(-.5));
		const report = controller.getSnapshot().deliveryReport;
		assert.ok(isDispositionReport(report));
		const missing = report.items.find(item => 'code' in item && item.code === 'sesx.media-missing');
		assert.ok(missing && 'scope' in missing);
		assert.deepEqual(missing.scope, { kind: 'media', id: 'Stereo.wav' });
	});
}
