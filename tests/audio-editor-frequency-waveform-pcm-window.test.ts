/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { clipSourceWindowRange } from '../src/common/editor/controller/source/waveform-analysis.ts';
import { createSourceLifecycleFixture } from './helpers/audio-editor-source-lifecycle-fixture.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

test('resident source buffers provide bounded padded waveform PCM windows', async () => {
	const fixture = createSourceLifecycleFixture();
	const samples = createFixtureSamples(100, (frame) => frame);
	fixture.cachedBuffers.set('source', { channels: [samples] });

	const window = await fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 20,
		endFrame: 30,
		sourcePaddingFrames: 8,
	});

	assert.ok(window && !('blockSize' in window));
	assert.equal(window?.startFrame, 12);
	assert.equal(window?.endFrame, 38);
	assert.equal(window?.visibleStartFrame, 20);
	assert.equal(window?.visibleEndFrame, 30);
	assert.deepEqual(window?.channels[0], samples.subarray(12, 38));
	assert.notEqual(window?.channels[0]?.buffer, samples.buffer);
	assert.equal(fixture.clipWaveformPcmWindows.get('clip')?.startFrame, 12);
	assert.equal(fixture.publishes(), 1);
});

test('ordinary waveform PCM windows retain their cached identity without frequency-only fields', async () => {
	const fixture = createSourceLifecycleFixture({ reuseContainedWaveformRequests: true });
	fixture.cachedBuffers.set('source', { channels: [new Float32Array(100)] });

	const first = await fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 20,
		endFrame: 30,
	});
	const cached = await fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 22,
		endFrame: 28,
	});

	assert.equal(first, fixture.clipWaveformPcmWindows.get('clip'));
	assert.equal(cached, first);
	assert.equal('visibleStartFrame' in (first ?? {}), false);
});

for (const residency of ['cached window', 'newly decoded buffer'] as const) {
	test(`returning to a ${residency} retires the obsolete viewport PCM request`, async () => {
		const fixture = createSourceLifecycleFixture({ reuseContainedWaveformRequests: true, ignoreWaveformAbort: true });
		const visible = { startFrame: 0, endFrame: 10 };
		const samples = { channels: [createFixtureSamples(100, (frame) => frame)] };
		fixture.cachedBuffers.set(fixture.source.id, samples);
		const initial = await fixture.service.requestWaveformPcmWindow('clip', visible);
		fixture.cachedBuffers.delete(fixture.source.id);
		const obsolete = fixture.service.requestWaveformPcmWindow('clip', { startFrame: 80, endFrame: 90 });
		if (residency === 'newly decoded buffer') {
			fixture.clipWaveformPcmWindows.clear();
			fixture.cachedBuffers.set(fixture.source.id, samples);
		}

		const current = await fixture.service.requestWaveformPcmWindow('clip', visible);
		const prompt = await Promise.race([obsolete, nextTurn('still reading the old viewport')]);
		fixture.resolveRead([new Float32Array(10)]);

		if (residency === 'cached window') assert.equal(current, initial);
		assert.ok(current);
		assert.equal(await obsolete, null);
		assert.equal(prompt, null);
		assert.equal(fixture.waveformPcmReadSignals[0]?.aborted, true);
		assert.equal(fixture.clipWaveformPcmWindows.get('clip'), current);
		assert.equal(fixture.publishes(), residency === 'cached window' ? 1 : 2);
	});
}

test('returning to cached waveform PCM keeps a caller-owned analysis read active', async () => {
	const fixture = createSourceLifecycleFixture({ reuseContainedWaveformRequests: true });
	const visible = { startFrame: 0, endFrame: 10 };
	fixture.cachedBuffers.set(fixture.source.id, { channels: [new Float32Array(100)] });
	const initial = await fixture.service.requestWaveformPcmWindow('clip', visible);
	fixture.cachedBuffers.delete(fixture.source.id);
	const controller = new AbortController();
	const analysis = fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 80, endFrame: 90, sourcePaddingFrames: 5, signal: controller.signal,
	});

	assert.equal(await fixture.service.requestWaveformPcmWindow('clip', visible), initial);
	assert.equal(fixture.waveformPcmReadSignals[0]?.aborted, false);
	fixture.resolveRead([new Float32Array(20)]);
	const result = await analysis;
	assert.ok(result && !('blockSize' in result));
	assert.equal(result.visibleStartFrame, 80);
	assert.equal(result.visibleEndFrame, 90);
});

test('releasing viewport demand stops the speculative read without starting storage work', async () => {
	const fixture = createSourceLifecycleFixture({ ignoreWaveformAbort: true });
	const pending = fixture.service.requestWaveformPcmWindow('clip', { startFrame: 80, endFrame: 90 });
	assert.equal(await fixture.service.requestWaveformPcmWindow('clip', { releaseViewport: true }), null);
	const prompt = await Promise.race([pending, nextTurn('still reading the old viewport')]);
	fixture.resolveRead([new Float32Array(10)]);

	assert.equal(prompt, null);
	assert.equal(await pending, null);
	assert.equal(fixture.waveformPcmReads(), 1);
	assert.equal(fixture.waveformPcmReadSignals[0]?.aborted, true);
	assert.equal(fixture.publishes(), 0);
});

test('releasing viewport demand preserves a padded analysis read even without a caller signal', async () => {
	const fixture = createSourceLifecycleFixture();
	const analysis = fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 80, endFrame: 90, sourcePaddingFrames: 5,
	});
	assert.equal(await fixture.service.requestWaveformPcmWindow('clip', { releaseViewport: true }), null);
	assert.equal(fixture.waveformPcmReadSignals[0]?.aborted, false);
	fixture.resolveRead([new Float32Array(20)]);
	assert.ok(await analysis);
	assert.equal(fixture.waveformPcmReads(), 1);
});

test('clip windows outside the available source skip both cached and stored PCM', async () => {
	for (const sourceStartFrame of [102, 120]) {
		for (const warm of [false, true]) {
			const fixture = createSourceLifecycleFixture({
				clipSourceWindowRange: (clip, startFrame, endFrame, frameCount, padding) => (
					clipSourceWindowRange({ ...clip, sourceStartFrame }, startFrame, endFrame, frameCount, padding)
				),
			});
			if (warm) fixture.cachedBuffers.set('source', { channels: [new Float32Array(100)] });

			const pending = fixture.service.requestWaveformPcmWindow('clip', { startFrame: 0, endFrame: 10 });
			fixture.resolveRead([new Float32Array()]);
			assert.equal(await pending, null);
			assert.equal(fixture.waveformPcmReads(), 0);
			assert.equal(fixture.clipWaveformPcmWindows.size, 0);
			assert.equal(fixture.publishes(), 0);
		}
	}
});

test('visible short stored waveform windows settle within the PCM byte budget', async () => {
	const fixture = createSourceLifecycleFixture({ additionalAudioClips: 4, reuseContainedWaveformRequests: true });
	const shortClips = fixture.clips.slice(0, 3);
	const short = { startFrame: 0, endFrame: 10 };
	const windows = [];
	for (const clip of shortClips) {
		const reading = fixture.service.requestWaveformPcmWindow(clip.id, short);
		fixture.resolveRead([new Float32Array(10), new Float32Array(10)]);
		windows.push(await reading);
	}
	assert.deepEqual([...fixture.clipWaveformPcmWindows.keys()], shortClips.map(clip => clip.id));
	for (const [index, clip] of shortClips.entries()) {
		assert.equal(await fixture.service.requestWaveformPcmWindow(clip.id, short), windows[index]);
	}
	assert.equal(fixture.waveformPcmReads(), shortClips.length, 'cache hits must not start a second storage pass');

	const largeClips = fixture.clips.slice(3);
	for (const clip of largeClips) {
		const reading = fixture.service.requestWaveformPcmWindow(clip.id, { startFrame: 0, endFrame: 100 });
		fixture.resolveRead([new Float32Array(100), new Float32Array(100)]);
		await reading;
	}
	assert.deepEqual([...fixture.clipWaveformPcmWindows.keys()], largeClips.map(clip => clip.id));
});

test('admitting a waveform window only measures the incoming samples', async () => {
	const fixture = createSourceLifecycleFixture({ additionalAudioClips: 63 });
	let measured = 0;
	class MeasuredChannel extends Float32Array {
		override get byteLength() {
			measured += 1;
			return super.byteLength;
		}
	}
	for (const clip of fixture.clips) {
		const reading = fixture.service.requestWaveformPcmWindow(clip.id, { startFrame: 0, endFrame: 4 });
		fixture.resolveRead([new MeasuredChannel(4)]);
		await reading;
	}
	assert.equal(fixture.clipWaveformPcmWindows.size, 64);
	assert.equal(measured, 64);
});

test('waveform cache resets release bytes for later windows', async () => {
	for (const reset of ['clear', 'invalidate'] as const) {
		const fixture = createSourceLifecycleFixture({ additionalAudioClips: 3 });
		const readWindow = async (clipId: string) => {
			const read = fixture.service.requestWaveformPcmWindow(clipId);
			fixture.resolveRead([new Float32Array(100), new Float32Array(100)]);
			return await read;
		};
		for (const clip of fixture.clips.slice(0, 2)) await readWindow(clip.id);
		assert.equal(fixture.clipWaveformPcmWindows.size, 2);
		if (reset === 'clear') fixture.service.clearWaveformPcmWindows();
		else await fixture.service.invalidateSourceRuntime(fixture.source.id);
		assert.equal(fixture.clipWaveformPcmWindows.size, 0);
		const laterClips = fixture.clips.slice(2);
		for (const clip of laterClips) await readWindow(clip.id);
		assert.deepEqual([...fixture.clipWaveformPcmWindows.keys()], laterClips.map(clip => clip.id));
	}
});

test('contained waveform PCM requests reuse an unsignaled read without sharing observer cancellation', async () => {
	const fixture = createSourceLifecycleFixture({ reuseContainedWaveformRequests: true });
	const observer = new AbortController();
	const first = fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 10,
		endFrame: 40,
	});
	const contained = fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 20,
		endFrame: 30,
		signal: observer.signal,
	});

	assert.equal(fixture.waveformPcmReads(), 1);
	assert.equal(fixture.waveformPcmReadSignals[0]?.aborted, false);
	observer.abort(new DOMException('Observer stopped waiting.', 'AbortError'));
	await assert.rejects(contained, { name: 'AbortError' });
	assert.equal(fixture.waveformPcmReadSignals[0]?.aborted, false);

	fixture.resolveRead([new Float32Array(30)]);
	assert.equal((await first)?.startFrame, 10);
});

test('a shared PCM read keeps analysis metadata private to each caller', async () => {
	const fixture = createSourceLifecycleFixture({ reuseContainedWaveformRequests: true });
	const padded = fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 10, endFrame: 40, sourcePaddingFrames: 5,
	});
	const ordinary = fixture.service.requestWaveformPcmWindow('clip', { startFrame: 20, endFrame: 30 });
	assert.equal(fixture.waveformPcmReads(), 1);
	fixture.resolveRead([new Float32Array(40)]);

	const [analysisWindow, ordinaryWindow] = await Promise.all([padded, ordinary]);
	assert.ok(analysisWindow && 'visibleStartFrame' in analysisWindow);
	assert.equal(analysisWindow.visibleStartFrame, 10);
	assert.equal(analysisWindow.visibleEndFrame, 40);
	assert.ok(ordinaryWindow);
	assert.equal('visibleStartFrame' in ordinaryWindow, false);
	assert.strictEqual(ordinaryWindow, fixture.clipWaveformPcmWindows.get('clip'));
});

for (const reset of ['clear', 'invalidate'] as const) {
	test(`${reset} releases a pending waveform PCM read before the reader settles`, async () => {
		const fixture = createSourceLifecycleFixture({ ignoreWaveformAbort: true });
		const pending = fixture.service.requestWaveformPcmWindow('clip', { startFrame: 0, endFrame: 20 });
		assert.equal(fixture.waveformPcmReads(), 1);
		if (reset === 'clear') fixture.service.clearWaveformPcmWindows();
		else await fixture.service.invalidateSourceRuntime(fixture.source.id);
		const prompt = await Promise.race([pending, nextTurn('still reading')]);
		fixture.resolveRead([new Float32Array(20)]);
		assert.equal(await pending, null);
		assert.equal(prompt, null);
		assert.equal(fixture.waveformPcmReadSignals[0]?.aborted, true);
		assert.equal(fixture.clipWaveformPcmWindows.size, 0);
		assert.equal(fixture.publishes(), 0);
	});
}

test('cancelling a waveform PCM read detaches it before an unresponsive provider completes', async () => {
	const fixture = createSourceLifecycleFixture({ ignoreWaveformAbort: true });
	const controller = new AbortController();
	const reason = new DOMException('Cancel the PCM window.', 'AbortError');
	const terminal = fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 0, endFrame: 20, signal: controller.signal,
	}).then(window => window, (error: unknown) => error);
	assert.equal(fixture.waveformPcmReads(), 1);
	controller.abort(reason);
	const prompt = await Promise.race([terminal, nextTurn('still reading')]);
	fixture.resolveRead([new Float32Array(20)]);

	assert.strictEqual(await terminal, reason);
	assert.strictEqual(prompt, reason);
	assert.equal(fixture.clipWaveformPcmRequests.size, 0);
	assert.equal(fixture.clipWaveformPcmWindows.size, 0);
	assert.equal(fixture.publishes(), 0);
});

test('an ordinary contained request does not inherit a frequency-owned read cancellation', async () => {
	const fixture = createSourceLifecycleFixture({ reuseContainedWaveformRequests: true });
	const owner = new AbortController();
	const frequencyRead = fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 10,
		endFrame: 40,
		signal: owner.signal,
	});
	const ordinaryRead = fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 20,
		endFrame: 30,
	});

	assert.equal(fixture.waveformPcmReads(), 2);
	assert.equal(fixture.waveformPcmReadSignals[1]?.aborted, false);
	owner.abort(new DOMException('Frequency window superseded.', 'AbortError'));
	await assert.rejects(frequencyRead, { name: 'AbortError' });
	assert.equal(fixture.waveformPcmReadSignals[1]?.aborted, false);
	fixture.resolveRead([new Float32Array(10)]);
	assert.equal((await ordinaryRead)?.startFrame, 20);
});

test('a contained request restarts an aborted owner read before its rejection settles', async () => {
	const fixture = createSourceLifecycleFixture({ reuseContainedWaveformRequests: true });
	const owner = new AbortController();
	const first = fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 10,
		endFrame: 40,
		signal: owner.signal,
	});

	owner.abort(new DOMException('Window superseded.', 'AbortError'));
	const replacement = fixture.service.requestWaveformPcmWindow('clip', {
		startFrame: 20,
		endFrame: 30,
	});

	assert.equal(fixture.waveformPcmReads(), 2);
	assert.equal(fixture.waveformPcmReadSignals[1]?.aborted, false);
	await assert.rejects(first, { name: 'AbortError' });
	fixture.resolveRead([new Float32Array(10)]);
	assert.equal((await replacement)?.startFrame, 20);
});
