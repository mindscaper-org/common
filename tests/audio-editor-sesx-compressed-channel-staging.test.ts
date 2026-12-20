/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isOfflineInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import type { BrowserContainerAudioSample } from '../src/common/editor/browser-container-audio-decode.ts';
import { prepareStreamedAudioImport } from '../src/common/editor/browser-streamed-audio-import.ts';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';

const sampleRate = 48_000;
const frames = 5;
const channels = [Float32Array.of(.125, -0, .25, -.125, .5), Float32Array.of(.375, -.25, -.375, .25, -.5)];
const maps = [
	'<channel index="0" sourceIndex="1"/><channel index="1" sourceIndex="0"/>',
	'<channel index="0" sourceIndex="1"/>',
	'<channel index="0" sourceIndex="1"/><channel index="1" sourceIndex="1"/>',
	'<channel index="0" sourceIndex="0"/><channel index="0" sourceIndex="1"/>',
	'<channel index="0" sourceIndex="2"/>',
];
const xml = `<sesx><session sampleRate="48000" audioChannelType="stereo"><tracks><audioTrack>
${maps.map((map, index) => `<audioClip name="Cut ${index}" fileID="recording" startPoint="${index * 10}" endPoint="${index * 10 + frames}" sourceInPoint="0" sourceOutPoint="${frames}">
<channelMap>${map}</channelMap></audioClip>`).join('')}
</audioTrack></tracks></session><files><file id="recording" relativePath="Bundle.mp3"/></files></sesx>`;

for (const cancelAtCommit of [false, true]) test(`SESX compressed import ${cancelAtCommit ? 'retires every source when selection ownership changes mid-commit' : 'coalesces uneven packets once for every valid authored layout'}`, async () => {
	const writes = new Map<string, Float32Array[][]>();
	const committed: string[] = [];
	const aborted: string[] = [];
	let nextId = 0, sessions = 0, streams = 0, disposed = 0, closedSamples = 0, prompts = 0;
	const fixture = createFixture({
		sourceChunkFrames: 2,
		createStableId: prefix => `${prefix}-${++nextId}`,
		adaptAudacityProject: importSoundscaperAudacityProject,
		prepareDawprojectAudio: (blob, _name, signal) => prepareStreamedAudioImport(blob, {
			signal,
			async openSession() {
				sessions += 1;
				return {
					sampleRate, channelCount: 2, durationSeconds: frames / sampleRate, timelineOrigin: 0,
					async *samples(): AsyncGenerator<BrowserContainerAudioSample> {
						streams += 1;
						assert.equal(streams, 1, 'a successful source attempt consumes its decoder exactly once');
						for (const [start, count] of [[0, 1], [1, 2], [3, 2]] as const) yield {
							timestamp: start / sampleRate, sampleRate, numberOfFrames: count, numberOfChannels: 2, duration: count / sampleRate,
							copyTo(destination, { planeIndex, frameOffset = 0, frameCount = count }) {
								const offset = start + frameOffset;
								destination.set(channels[planeIndex]!.subarray(offset, offset + frameCount));
							},
							close() { closedSamples += 1; },
						};
					},
					dispose() { disposed += 1; },
				};
			},
		}),
	});
	fixture.runtime.store.beginSourceWrite = async id => ({
		async write(packet) {
			const packets = writes.get(id) ?? [];
			packets.push(packet.map(channel => channel.slice()));
			writes.set(id, packets);
		},
		async commit() {
			committed.push(id);
			if (cancelAtCommit) fixture.replaceProject('unrelated-project');
		},
		async abort() { aborted.push(id); },
	});
	const service = createNativeProjectService(fixture.runtime);
	const opening = service.openSesx(new File([xml], 'Selection.sesx'), {
		mediaFiles: [new File(['decoded fixture'], 'Bundle.mp3', { type: 'audio/mpeg' })],
		requestBrowserMedia: async ({ missingNames }) => {
			prompts += 1;
			assert.deepEqual(missingNames, ['Bundle.mp3']);
			return { kind: 'offline' };
		},
	});
	if (cancelAtCommit) {
		await assert.rejects(opening, { name: 'AbortError' });
		assert.equal(committed.length, 1);
		assert.deepEqual(fixture.deletedSources, committed);
		assert.deepEqual(new Set(aborted), new Set(writes.keys()));
		assert.deepEqual(fixture.switched, []);
	} else {
		const opened = await opening;
		assert.ok(opened);
		assert.deepEqual(aborted, []);
		assert.deepEqual(fixture.deletedSources, []);
		const { sources, clips } = clipboardProject(opened.project);
		const selectors = [[1, 0], [1], [1, 1]] as const;
		for (const [index, selector] of selectors.entries()) {
			const source = sources[index];
			assert.ok(source && !isOfflineInterchangeAudioSource(source));
			assert.deepEqual(writes.get(source.id), [0, 2, 4].map(start =>
				selector.map(channel => channels[channel]!.slice(start, start + 2))));
		}
		assert.deepEqual(clips.slice(3).map(clip => {
			assert.ok(clip.kind === 'audio');
			return [clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame];
		}), [[30, frames, 0], [40, frames, 0]]);
		assert.equal(sources.filter(isOfflineInterchangeAudioSource).length, 2);
		assert.ok(sources.filter(isOfflineInterchangeAudioSource).every(source => !writes.has(source.id)));
		const report = opened.report as { items: readonly Readonly<{ code: string }>[] };
		assert.equal(report.items.filter(item => item.code === 'sesx.channel-map-omitted').length, 2);
	}
	assert.equal(sessions, 1);
	assert.equal(streams, 1);
	assert.equal(disposed, 1);
	assert.equal(closedSamples, 3);
	assert.equal(prompts, cancelAtCommit ? 0 : 1);
});
