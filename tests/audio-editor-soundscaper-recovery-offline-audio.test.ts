/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync, zipSync } from 'fflate';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { SCAPE_OFFLINE_AUDIO_ENCODING } from '../src/common/editor/scape-offline-audio-asset.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { digestBytes } from '../src/common/media/bytes.ts';
import { createSoundscaperProject, validateSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createSoundscaperEphemeralProjectStore } from '../src/soundscaper/editor-project-store.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const sampleRate = 48_000;
const pcm = Float32Array.of(0.125, -0, -0.75, 0.25);

for (const { damage, losePcm, loseOffline, incompatible } of [
	{ damage: 'unrelated PCM member', losePcm: true, loseOffline: false, incompatible: false },
	{ damage: 'offline descriptor geometry', losePcm: true, loseOffline: false, incompatible: true },
	{ damage: 'item with incompatible offline manifest digest', losePcm: true, loseOffline: true, incompatible: true },
	{ damage: 'offline descriptor body', losePcm: false, loseOffline: true, incompatible: false },
	{ damage: 'offline descriptor body and unrelated PCM', losePcm: true, loseOffline: true, incompatible: false },
]) {
	void test(`Scape Recover Copy checks an intentional offline source after loss of ${damage}`, async context => {
		const sender = createSoundscaperEphemeralProjectStore();
		const recipient = createSoundscaperEphemeralProjectStore();
		context.after(async () => { await Promise.all([sender.close(), recipient.close()]); });
		const native = createSoundscaperScapeNativeRuntime();
		const healthy = createAudioSource({ id: 'healthy', sampleRate, channelCount: 1, frameCount: pcm.length });
		const missing = createAudioSource({ id: 'damaged', sampleRate, channelCount: 1, frameCount: pcm.length });
		const offline = createAudioSource({ id: 'unavailable', sampleRate, channelCount: 1, frameCount: 17,
			opaqueExtensions: { 'soundscaper.interchange': { format: 'sesx', mediaId: 'native-offline',
				path: 'Originals/Unavailable.wav', offline: true } },
		});
		const clips = [healthy, missing, offline].map((source, index) => createAudioClip({ id: `clip-${source.id}`,
			sourceId: source.id, timelineStartFrame: 480 + index * 240, durationFrames: pcm.length,
			sourceDurationFrames: pcm.length, sourceStartFrame: source === offline ? 13 : 0,
		}));
		const binned = createAudioClip({ id: 'alternate', sourceId: offline.id, sourceStartFrame: 1,
			durationFrames: 3, sourceDurationFrames: 3, binItemId: 'alternate' });
		const project = createSoundscaperProject({ id: 'recover-offline-audio', sampleRate, sources: [healthy, missing, offline],
			clips, tracks: [createAudioTrack({ id: 'main', clipIds: clips.map(({ id }) => id) })], projectBin: { clips: [binned] },
		});
		for (const source of [healthy, missing]) {
			const writer = await sender.beginSourceWrite(source.storageKey, source);
			await writer.write([pcm]); await writer.commit();
		}
		const exported = await native.exportScapeProject(project, sender);
		assert.ok(exported.blob);
		const contents = unzipSync(new Uint8Array(await exported.blob.arrayBuffer()));
		const missingAsset = exported.manifest.assets.find(asset => asset.sourceId === missing.id);
		const offlineAsset = exported.manifest.assets.find(asset => asset.sourceId === offline.id);
		assert.ok(missingAsset && offlineAsset?.encoding === SCAPE_OFFLINE_AUDIO_ENCODING);
		if (losePcm) delete contents[missingAsset.entry];
		if (incompatible) {
			const originalDescriptor = contents[offlineAsset.entry];
			assert.ok(originalDescriptor);
			const decoder = new TextDecoder(), encoder = new TextEncoder();
			const changedBody = encoder.encode(decoder.decode(originalDescriptor).replace('"frameCount":17', '"frameCount":18'));
			assert.notDeepEqual(changedBody, originalDescriptor);
			assert.equal(changedBody.byteLength, originalDescriptor.byteLength);
			contents[offlineAsset.entry] = changedBody;
			contents['manifest.json'] = encoder.encode(JSON.stringify({ ...exported.manifest,
				assets: exported.manifest.assets.map(asset => asset === offlineAsset ? { ...asset, sha256: digestBytes(changedBody) } : asset),
			}));
		}
		if (loseOffline) delete contents[offlineAsset.entry];
		const damaged = new Blob([Uint8Array.from(zipSync(contents, { level: 0 }))]);
		if (loseOffline) await assert.rejects(native.importScapeProject(damaged, recipient, { recover: false }), /missing/iu);
		const preserveOffline = !incompatible;
		if (!losePcm) {
			// A restored member alone must still surface a bounded recovery decision.
			const { controller, store } = await controllerSession(context, { scapeProjectRuntime: native });
			const originalId = controller.project?.id;
			const file = new File([damaged], 'Recover Offline.sscape');
			const cancelled = await openWorkspaceProjectFile(controller, file, selected => controller.actions.project.openScapeFile(selected, request => {
				assert.equal(request.kind, 'recovery');
				return 'cancel';
			}));
			assert.deepEqual(cancelled, { cancelled: true });
			assert.equal(controller.project?.id, originalId);
			assert.equal(await store.getSourceMetadata(offline.storageKey), null);
			await openWorkspaceProjectFile(controller, file, selected => controller.actions.project.openScapeFile(selected, request => {
				assert.equal(request.kind, 'recovery');
				return 'copy';
			}));
			assert.ok(validateSoundscaperProject(controller.project));
			assert.notEqual(controller.project.id, project.id);
			assert.deepEqual(controller.project.sources, project.sources);
			assert.deepEqual(controller.project.clips, project.clips);
			assert.deepEqual(controller.project.projectBin.clips, project.projectBin.clips);
			assert.equal(await store.getSourceMetadata(offline.storageKey), null);
		}
		const result = await native.importScapeProject(damaged, recipient, { recover: true });
		const reopened: unknown = await recipient.loadProject(result.project.id);
		assert.ok(validateSoundscaperProject(reopened));
		assert.notEqual(reopened.id, project.id);
		assert.deepEqual(reopened.sources, [healthy, ...(!losePcm ? [missing] : []), ...(preserveOffline ? [offline] : [])]);
		assert.deepEqual(reopened.clips, [clips[0], ...(!losePcm ? [clips[1]] : []), ...(preserveOffline ? [clips[2]] : [])]);
		assert.deepEqual(reopened.projectBin.clips, preserveOffline ? project.projectBin.clips : []);
		assert.deepEqual(await readCustodyPcm(recipient, healthy), [pcm]);
		assert.equal(await recipient.getSourceMetadata(offline.storageKey), null);
		if (losePcm) assert.equal(await recipient.getSourceMetadata(missing.storageKey), null);
		else assert.deepEqual(await readCustodyPcm(recipient, missing), [pcm]);
		const reasons = result.recoveryChanges?.map((change: unknown) =>
			change && typeof change === 'object' && 'reasonCode' in change ? change.reasonCode : null);
		assert.ok(reasons);
		assert.equal(reasons.includes('clip-media-unavailable'), losePcm || incompatible);
		assert.equal(reasons.includes('bin-media-unavailable'), incompatible);
		if (preserveOffline && loseOffline) {
			assert.ok(result.recoveryChanges?.some((change: unknown) => change && typeof change === 'object'
				&& 'reason' in change && typeof change.reason === 'string' && /restored.*offline audio reference/iu.test(change.reason)));
			const saved = await native.exportScapeProject(reopened, recipient);
			assert.deepEqual(saved.manifest.assets.find(asset => asset.sourceId === offline.id), offlineAsset);
		}
	});
}
