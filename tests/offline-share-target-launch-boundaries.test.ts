/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	collectSharedFiles,
	sharedFilesBodyUrl,
	sharedFilesManifestUrl,
	SHARED_FILES_CACHE_NAME,
} from '../src/common/offline/share-target-launch.ts';
import { deferred as createTestDeferred } from './helpers/async-test-control.ts';

const ORIGIN = 'https://soundscaper.org';

test('body responses are acquired before the manifest is claimed', async () => {
	const token = '6'.repeat(32);
	const manifestUrl = sharedFilesManifestUrl(token);
	let manifestAvailable = true;
	const cache = {
		match: async (url: string): Promise<Response | undefined> => {
			if (url === manifestUrl) return new Response(JSON.stringify({
				schemaVersion: 1,
				files: [{ name: 'held.wav', type: 'audio/wav', byteLength: 4 }],
			}));
			assert.equal(manifestAvailable, true, 'body matching must precede the manifest claim');
			return new Response('held');
		},
		delete: async (url: string): Promise<boolean> => {
			if (url !== manifestUrl) return true;
			const claimed = manifestAvailable;
			manifestAvailable = false;
			return claimed;
		},
	};

	const result = await collectSharedFiles({
		href: `${ORIGIN}/en/?share=${token}`,
		caches: { open: async () => cache },
		replaceAddress: () => undefined,
	});

	assert.equal(result.status, 'collected');
	assert.equal(await result.files[0]?.text(), 'held');
});

for (const stage of ['cache open', 'manifest lookup', 'manifest read', 'manifest body transport'] as const) {
	test(`a transient ${stage} refusal retries the same share once before claiming it`, async () => {
		const token = '4'.repeat(32);
		const manifestUrl = sharedFilesManifestUrl(token);
		const bodyUrl = sharedFilesBodyUrl(token, 0);
		const error = stage === 'manifest body transport' ? new TypeError('Failed to fetch')
			: new DOMException('The cache operation was interrupted', stage === 'manifest read' ? 'AbortError' : 'UnknownError');
		const manifest = JSON.stringify({ schemaVersion: 1, files: [{ name: 'recovered.wav', type: 'audio/wav', byteLength: 4 }] });
		const deleted: string[] = [], addresses: string[] = [], errors: unknown[] = [], delivered: string[] = [];
		let opens = 0, manifests = 0, bodies = 0;
		const cache = {
			match: async (url: string): Promise<Response | undefined> => {
				if (url === manifestUrl) {
					manifests += 1;
					if (manifests === 1 && stage === 'manifest lookup') throw error;
					if (manifests === 1 && (stage === 'manifest read' || stage === 'manifest body transport')) {
						return new Response(new ReadableStream({ start(controller) { controller.error(error); } }));
					}
					return new Response(manifest);
				}
				assert.equal(url, bodyUrl);
				bodies += 1;
				return new Response('wave');
			},
			delete: async (url: string): Promise<boolean> => {
				deleted.push(url);
				return true;
			},
		};
		const result = await collectSharedFiles({
			href: `${ORIGIN}/en/?share=${token}&view=timeline`,
			caches: { open: async () => {
				opens += 1;
				if (opens === 1 && stage === 'cache open') throw error;
				return cache;
			} },
			replaceAddress: address => { addresses.push(address); },
			onError: value => { errors.push(value); },
			deliver: batch => { for (const file of batch.files) delivered.push(file.name); },
		});
		assert.equal(result.status, 'collected');
		assert.equal(await result.files[0]?.text(), 'wave');
		assert.deepEqual(delivered, ['recovered.wav']);
		assert.deepEqual(errors, []);
		assert.deepEqual(addresses, ['/en/?view=timeline']);
		assert.equal(opens, 2);
		assert.equal(manifests, stage === 'cache open' ? 1 : 2);
		assert.equal(bodies, 1);
		assert.deepEqual(deleted, [manifestUrl, bodyUrl]);
	});
}

for (const { name, attempts } of [{ name: 'UnknownError', attempts: 2 }, { name: 'NotAllowedError', attempts: 1 }, { name: 'TypeError', attempts: 1 }]) {
	test(`${name} pre-claim read failure reports only its final cause without deleting the stash`, async () => {
		const token = '5'.repeat(32);
		const errors: unknown[] = [], failures: Error[] = [];
		let deletions = 0;
		const result = await collectSharedFiles({
			href: `${ORIGIN}/en/?share=${token}`,
			caches: { open: async () => ({
				match: async () => {
					const failure = name === 'TypeError' ? new TypeError('The cache lookup was inadmissible')
					: new DOMException('The cache read failed', name);
					failures.push(failure);
					throw failure;
				},
				delete: async () => { deletions += 1; return true; },
			}) },
			replaceAddress: () => undefined,
			onError: error => { errors.push(error); },
			deliver: () => assert.fail('an unreadable manifest cannot deliver a file'),
		});
		assert.equal(result.status, 'unreadable');
		assert.equal(failures.length, attempts);
		assert.equal(deletions, 0);
		assert.deepEqual(errors, [failures.at(-1)]);
	});
}

test('a rejected manifest claim cancels every body acquired before it without retrying the claim', async () => {
	const token = '2'.repeat(32);
	const failure = new DOMException('manifest claim failed', 'AbortError');
	let cancelled = false;
	let claims = 0;
	const cache = {
		match: async (url: string): Promise<Response | undefined> => (
			url === sharedFilesManifestUrl(token)
				? new Response(JSON.stringify({
					schemaVersion: 1,
					files: [{ name: 'held.wav', type: 'audio/wav', byteLength: 1 }],
				}))
				: new Response(new ReadableStream({ cancel() { cancelled = true; } }))
		),
		delete: async (): Promise<boolean> => { claims += 1; throw failure; },
	};
	const errors: unknown[] = [];

	const result = await collectSharedFiles({
		href: `${ORIGIN}/en/?share=${token}`,
		caches: { open: async () => cache },
		replaceAddress: () => undefined,
		onError: (error) => { errors.push(error); },
	});

	assert.equal(result.status, 'unreadable');
	assert.equal(cancelled, true);
	assert.equal(claims, 1);
	assert.deepEqual(errors, [failure]);
});

test('a stashed body is streamed only until its actual bytes exceed its declaration', async () => {
	const token = '9'.repeat(32);
	const errors: unknown[] = [];
	const deleted: string[] = [];
	let cancelled = false;
	let blobCalls = 0;
	const manifest = new Response(JSON.stringify({
		schemaVersion: 1,
		files: [{ name: 'forged.wav', type: 'audio/wav', byteLength: 4 }],
	}));
	const body = {
		body: new ReadableStream<Uint8Array>({
			start(controller) { controller.enqueue(Uint8Array.of(1, 2, 3, 4, 5)); },
			cancel() { cancelled = true; },
		}),
		blob: async () => { blobCalls += 1; throw new Error('the body must be streamed'); },
	} as unknown as Response;
	const cache = {
		match: async (url: string): Promise<Response | undefined> => (
			url === sharedFilesManifestUrl(token) ? manifest.clone() : body
		),
		delete: async (url: string): Promise<boolean> => { deleted.push(url); return true; },
	};

	const result = await collectSharedFiles({
		href: `${ORIGIN}/en/?share=${token}`,
		caches: { open: async () => cache },
		replaceAddress: () => undefined,
		onError: (error) => { errors.push(error); },
	});

	assert.equal(result.status, 'missing');
	assert.equal(blobCalls, 0);
	assert.equal(cancelled, true, 'the unread remainder is cancelled at the first oversized chunk');
	assert.equal(errors.length, 1);
	assert.match(String((errors[0] as Error).message), /forged\.wav/u);
	assert.deepEqual(deleted, [sharedFilesManifestUrl(token), sharedFilesBodyUrl(token, 0)]);
});

test('an invalid streamed chunk cancels the claimed body before collection fails', async () => {
	const token = '7'.repeat(32);
	const failureReports: unknown[] = [];
	let cancelled = false;
	const manifestUrl = sharedFilesManifestUrl(token);
	const body = {
		body: new ReadableStream<Uint8Array>({
			start(controller) { controller.enqueue(new Uint8Array()); },
			cancel() { cancelled = true; },
		}),
	} as unknown as Response;
	const cache = {
		match: async (url: string): Promise<Response | undefined> => url === manifestUrl
			? new Response(JSON.stringify({
				schemaVersion: 1,
				files: [{ name: 'invalid.wav', type: 'audio/wav', byteLength: 1 }],
			}))
			: body,
		delete: async () => true,
	};

	const result = await collectSharedFiles({
		href: `${ORIGIN}/en/?share=${token}`,
		caches: { open: async () => cache },
		replaceAddress: () => undefined,
		onError: (error) => { failureReports.push(error); },
	});

	assert.equal(result.status, 'unreadable');
	assert.equal(cancelled, true);
	assert.match(String((failureReports[0] as Error).message), /invalid body chunk/u);
});

test('a fatal byte-budget failure cancels every later response acquired before the claim', async () => {
	const token = '5'.repeat(32);
	class ExcessiveChunk extends Uint8Array {
		override get byteLength(): number { return 512 * 1024 * 1024 + 1; }
	}
	let laterCancelled = false;
	const cache = {
		match: async (url: string): Promise<Response | undefined> => {
			if (url === sharedFilesManifestUrl(token)) return new Response(JSON.stringify({
				schemaVersion: 1,
				files: [
					{ name: 'failed.wav', type: 'audio/wav', byteLength: 1 },
					{ name: 'unread.wav', type: 'audio/wav', byteLength: 1 },
				],
			}));
			if (url === sharedFilesBodyUrl(token, 0)) return new Response(new ReadableStream({
				pull(controller) { controller.enqueue(new ExcessiveChunk([1])); },
			}));
			return new Response(new ReadableStream({
				cancel() { laterCancelled = true; },
			}));
		},
		delete: async () => true,
	};
	const errors: unknown[] = [];

	const result = await collectSharedFiles({
		href: `${ORIGIN}/en/?share=${token}`,
		caches: { open: async () => cache },
		replaceAddress: () => undefined,
		onError: (error) => { errors.push(error); },
	});

	assert.equal(result.status, 'unreadable');
	assert.equal(errors.length, 1);
	assert.match(String((errors[0] as Error).message), /actual byte limit/u);
	assert.equal(laterCancelled, true);
});

test('actual streamed bytes retain an aggregate bound across malformed bodies', async () => {
	class AggregateLimitChunk extends Uint8Array {
		override get byteLength(): number { return 512 * 1024 * 1024; }
	}
	const token = '4'.repeat(32);
	let aggregateBodyCancelled = false;
	const cache = {
		match: async (url: string): Promise<Response | undefined> => {
			if (url === sharedFilesManifestUrl(token)) return new Response(JSON.stringify({
				schemaVersion: 1,
				files: [
					{ name: 'forged.wav', type: 'audio/wav', byteLength: 1 },
					{ name: 'overflow.wav', type: 'audio/wav', byteLength: 1 },
				],
			}));
			const chunk = url === sharedFilesBodyUrl(token, 0)
				? new AggregateLimitChunk([1])
				: Uint8Array.of(2);
			return new Response(new ReadableStream<Uint8Array>({
				start(controller) { controller.enqueue(chunk); },
				cancel() {
					if (url === sharedFilesBodyUrl(token, 1)) aggregateBodyCancelled = true;
				},
			}));
		},
		delete: async () => true,
	};
	const errors: unknown[] = [];

	const result = await collectSharedFiles({
		href: `${ORIGIN}/en/?share=${token}`,
		caches: { open: async () => cache },
		replaceAddress: () => undefined,
		onError: (error) => { errors.push(error); },
	});

	assert.equal(result.status, 'unreadable');
	assert.equal(aggregateBodyCancelled, true);
	assert.match(String((errors.at(-1) as Error).message), /actual byte limit/u);
});

test('stash cleanup attempts every body after an individual deletion fails', async () => {
	const token = '3'.repeat(32);
	const failure = new Error('first body could not be deleted');
	const deleted: string[] = [];
	const cache = {
		match: async (url: string): Promise<Response | undefined> => (
			url === sharedFilesManifestUrl(token)
				? new Response(JSON.stringify({
					schemaVersion: 1,
					files: [0, 1, 2].map((index) => ({
						name: `${index}.wav`, type: 'audio/wav', byteLength: 1,
					})),
				}))
				: new Response('x')
		),
		delete: async (url: string): Promise<boolean> => {
			deleted.push(url);
			if (url === sharedFilesBodyUrl(token, 0)) throw failure;
			return true;
		},
	};
	const errors: unknown[] = [];

	const result = await collectSharedFiles({
		href: `${ORIGIN}/en/?share=${token}`,
		caches: { open: async () => cache },
		deliver: () => undefined,
		replaceAddress: () => undefined,
		onError: (error) => { errors.push(error); },
	});

	assert.equal(result.status, 'collected');
	assert.equal(result.files.length, 3);
	assert.deepEqual(errors, [failure]);
	assert.deepEqual(deleted, [
		sharedFilesManifestUrl(token),
		sharedFilesBodyUrl(token, 0),
		sharedFilesBodyUrl(token, 1),
		sharedFilesBodyUrl(token, 2),
	]);
});

test('concurrent collectors let only the manifest claimant read and deliver a stash', async () => {
	const token = '8'.repeat(32);
	const manifestUrl = sharedFilesManifestUrl(token);
	const bodyUrl = sharedFilesBodyUrl(token, 0);
	const contents = 'one delivery';
	const entries = new Map<string, Response>([
		[manifestUrl, new Response(JSON.stringify({
			schemaVersion: 1,
			files: [{ name: 'Once.wav', type: 'audio/wav', byteLength: contents.length }],
		}))],
		[bodyUrl, new Response(contents)],
	]);
	let manifestMatches = 0;
	let cancelledLoserBodies = 0;
	const bodyBytes = new TextEncoder().encode(contents);
	const { promise: bothMatched, resolve: releaseMatches } = createTestDeferred<void>();
	const cache = {
		match: async (url: string): Promise<Response | undefined> => {
			if (url === bodyUrl) {
				let sent = false;
				return new Response(new ReadableStream<Uint8Array>({
					pull(controller) {
						if (sent) controller.close();
						else { sent = true; controller.enqueue(bodyBytes); }
					},
					cancel() { cancelledLoserBodies += 1; },
				}));
			}
			const response = entries.get(url)?.clone();
			manifestMatches += 1;
			if (manifestMatches === 2) releaseMatches();
			await bothMatched;
			return response;
		},
		delete: async (url: string): Promise<boolean> => entries.delete(url),
	};
	const deliveries: string[][] = [];
	const collectOnce = () => collectSharedFiles({
		href: `${ORIGIN}/en/?share=${token}`,
		caches: { open: async (name) => {
			assert.equal(name, SHARED_FILES_CACHE_NAME);
			return cache;
		} },
		deliver: ({ files }) => { deliveries.push(files.map(({ name }) => name)); },
		replaceAddress: () => undefined,
	});

	const results = await Promise.all([collectOnce(), collectOnce()]);

	assert.deepEqual(results.map(({ status }) => status).sort(), ['collected', 'missing']);
	assert.deepEqual(deliveries, [['Once.wav']]);
	assert.equal(cancelledLoserBodies, 1);
	assert.deepEqual([...entries.keys()], []);
});
