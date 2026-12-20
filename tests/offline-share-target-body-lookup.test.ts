/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { handleShareTargetSubmission } from '../scripts/lib/offline-share-target-worker.mjs';
import { collectSharedFiles, sharedFilesBodyUrl, sharedFilesManifestUrl } from '../src/common/offline/share-target-launch.ts';
import { importWorkspaceRoutedFiles } from '../src/common/editor/ui/workspace/import-workspace-routed-files.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { storedChannel } from './helpers/audio-editor-multitrack-selection-harness.js';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { deferred } from './helpers/async-test-control.ts';

const origin = 'https://soundscaper.org';
const expected = new Map([
	['First take', new Float32Array([0.25, -0.5, 0.125, -0.75])],
	['Second take', new Float32Array([0.125, -0.25, 0.5, -0.75])],
]);

async function stashRecordingShare() {
	const entries = new Map<string, Readonly<{ body: ArrayBuffer; headers: Headers }>>();
	const cache = {
		match: async (url: string) => {
			const entry = entries.get(String(url));
			return entry && new Response(entry.body.slice(0), { headers: entry.headers });
		},
		put: async (url: string, value: Response) => {
			entries.set(String(url), { body: await value.arrayBuffer(), headers: new Headers(value.headers) });
		},
		delete: async (url: string) => entries.delete(String(url)),
		keys: async () => [...entries.keys()].map(path => new Request(`${origin}${path}`)),
	};
	const body = new FormData();
	for (const [name, pcm] of expected) {
		const wav = Uint8Array.from(encodeWav([pcm], { sampleRate: 48_000, float: true }));
		body.append('media', new File([wav], `${name}.wav`, { type: 'audio/wav' }));
	}
	const response = await handleShareTargetSubmission({
		configuration: { scope: '/', fallbacks: { standard: '/en/', embedded: '/embed/en/' } },
		cacheStorage: { open: async () => cache },
		request: new Request(`${origin}/share-target`, { method: 'POST', body }),
	});
	assert.equal(response.status, 303);
	const href = new URL(String(response.headers.get('location')));
	const token = href.searchParams.get('share');
	assert.ok(token);
	return { href: href.href, entries, cache, bodyUrl: sharedFilesBodyUrl(token, 0), manifestUrl: sharedFilesManifestUrl(token) };
}

for (const [label, errorName, failures, attempts, allRecovered] of [
	['one interrupted lookup', 'AbortError', 1, 2, true],
	['one temporary cache error', 'UnknownError', 1, 2, true],
	['persistent interrupted lookups', 'AbortError', 2, 2, false],
	['a denied lookup', 'NotAllowedError', 1, 1, false],
	['a missing cache entry', null, 0, 1, false],
] as const) test(`receiving a worker-stashed share handles ${label} with exact remaining PCM`, async context => {
	const { controller, store } = await controllerSession(context);
	const { href, entries, cache, bodyUrl, manifestUrl } = await stashRecordingShare();
	if (errorName === null) assert.equal(entries.delete(bodyUrl), true);
	const failure = errorName === null ? null : new DOMException('The local cache lookup failed', errorName);
	const errors: unknown[] = [];
	let firstFileLookups = 0;
	const result = await collectSharedFiles({
		href,
		caches: { open: async () => ({ ...cache, match: async (url: string) => {
			if (url === bodyUrl && ++firstFileLookups <= failures && failure) {
				assert.ok(entries.has(bodyUrl));
				assert.ok(entries.has(manifestUrl));
				throw failure;
			}
			return cache.match(url);
		} }) },
		replaceAddress: () => undefined,
		onError: error => { errors.push(error); },
		deliver: launch => importWorkspaceRoutedFiles({
			controller, files: launch.files, importOptions: { destination: 'timeline' }, projectBinVisible: false,
			openProjectFile: () => assert.fail('Unexpected project route'),
			requestCueImport: () => assert.fail('Unexpected CUE route'),
		}),
	});
	assert.equal(result.status, 'collected');
	const project = clipboardProject(controller.project);
	assert.deepEqual(project.clips.map(clip => clip.title), allRecovered ? [...expected.keys()] : ['Second take']);
	assert.equal(firstFileLookups, attempts);
	assert.equal(entries.size, 0);
	if (failure) assert.deepEqual(errors, allRecovered ? [] : [failure]);
	else assert.match(String(errors[0]), /A shared file was missing from the handoff: First take\.wav/u);
	for (const clip of project.clips) {
		assert.ok(clip.kind === 'audio');
		assert.deepEqual(await storedChannel(store, clip.sourceId, 0), expected.get(clip.title));
	}
});

test('a collector delayed by a body retry yields to the document that claimed the share', async () => {
	const { href, entries, cache, bodyUrl } = await stashRecordingShare();
	const retryStarted = deferred<void>();
	const releaseRetry = deferred<void>();
	let firstFileLookups = 0;
	const deliveries: string[] = [];
	const errors: unknown[] = [];
	const waiting = collectSharedFiles({
		href,
		caches: { open: async () => ({ ...cache, match: async (url: string) => {
			if (url === bodyUrl) {
				firstFileLookups += 1;
				if (firstFileLookups === 1) throw new DOMException('Interrupted cache lookup', 'AbortError');
				retryStarted.resolve();
				await releaseRetry.promise;
			}
			return cache.match(url);
		} }) },
		replaceAddress: () => undefined,
		onError: error => { errors.push(error); },
		deliver: () => { deliveries.push('waiting'); },
	});
	try {
		await Promise.race([retryStarted.promise, waiting.then(() => assert.fail('The waiting collector did not retry'))]);
		const winner = await collectSharedFiles({
			href, caches: { open: async () => cache }, replaceAddress: () => undefined,
			deliver: () => { deliveries.push('winner'); },
		});
		assert.equal(winner.status, 'collected');
		assert.deepEqual(winner.files.map(file => file.name), ['First take.wav', 'Second take.wav']);
	} finally { releaseRetry.resolve(); }
	assert.equal((await waiting).status, 'missing');
	assert.deepEqual(deliveries, ['winner']);
	assert.deepEqual(errors, []);
	assert.equal(entries.size, 0);
});
