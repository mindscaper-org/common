/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { PendingProjectQueue, createPendingProjectDelivery, enqueueDesktopProjectPath } from '../desktop/file-associations.js';
import { ReadCapabilityStore } from '../desktop/file-capabilities.js';
import { createProtocolHandler } from '../desktop/protocol.js';
import { registerSelectedReadCapability } from '../desktop/read-selection-service.js';
import { createScapeOpenOfferClaim, releasePendingProjectOpenRead, type ReadableProjectOpenOffer } from '../desktop/scape-open-offer-claim.ts';
import { deferred } from './helpers/async-test-control.ts';
import { allocateTestTempDirectory } from './helpers/test-temp-directory.ts';

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const PCM_ARCHIVE_PREFIX = Uint8Array.of(0x50, 0x4b, 3, 4, 17, 18);
type SelectedDescriptor = Awaited<ReturnType<typeof registerSelectedReadCapability>>;
type OriginalFile = Parameters<typeof releasePendingProjectOpenRead>[4];

for (const caseName of ['unchanged', 'changed', 'explicitly released', 'owner retired'] as const) test(`an expired Scape offer keeps exact shell open custody when ${caseName}`, async () => {
	const root = await allocateTestTempDirectory('scape-shell-claim-');
	const path = join(root, 'desktop-offer.sscape');
	let owner = Object.freeze({});
	let ownerCurrent = true;
	let now = 0;
	let reopened = 0;
	let registeredId: string | null = null;
	const pending = deferred<void>();
	const started = deferred<void>();
	const store = new ReadCapabilityStore({ now: () => now });
	const originalFile = { id: 'a'.repeat(48), name: 'desktop-offer.sscape' };
	const offers: SelectedDescriptor[] = [];
	const releasedOriginals: Array<Readonly<{ id: string; owner: object }>> = [];
	const errors: unknown[] = [];
	try {
		await writeFile(path, PCM_ARCHIVE_PREFIX);
		const queue = new PendingProjectQueue(createPendingProjectDelivery({
			isReady: () => true,
			currentOwner: () => owner,
			isOwnerCurrent: (value: object) => value === owner && ownerCurrent,
			register: async (value: string, currentOwner: object) => ({
				...await registerSelectedReadCapability(store, value, { owner: currentOwner, purpose: 'project' }), originalFile,
			}),
			prepareOffer: (descriptor: SelectedDescriptor, currentOwner: object) => createScapeOpenOfferClaim({
				descriptor, owner: currentOwner, isCurrent: () => ownerCurrent && owner === currentOwner,
				readCapabilities: {
					resolveOriginalFileGrant: (id, options) => store.resolveOriginalFileGrant(id, options),
					release: (id, options) => store.release(id, options),
					registerScapeRangePath: async (replacement, options) => {
						reopened++;
						const result = await store.registerScapeRangePath(replacement, options);
						registeredId = result.id;
						started.resolve();
						if (caseName === 'owner retired') await pending.promise;
						return result;
					},
				},
			}),
			release: (id: string, currentOwner: object, original: OriginalFile) => releasePendingProjectOpenRead(store, {
				release: (originalId, claim) => { releasedOriginals.push({ id: originalId, owner: claim.owner }); return true; },
			}, id, currentOwner, original),
			send: (descriptor: SelectedDescriptor) => { offers.push(descriptor); return true; },
			onOffer: (id: string, value: string, currentOwner: object, claim?: ReadableProjectOpenOffer) => queue.trackOffer(id, value, currentOwner, claim),
			reportError: (error: unknown) => errors.push(error),
		}));
		enqueueDesktopProjectPath(queue, path, { enabled: true, ready: false });
		await queue.dispatch();
		const [offer] = offers;
		assert.ok(offer);
		assert.equal(await queue.claimReadableOffer(offer.id, {}), false);
		assert.equal(offers.length, 1);

		if (caseName === 'changed') {
			const substitute = join(root, 'substitute.sscape');
			await writeFile(substitute, Uint8Array.from(PCM_ARCHIVE_PREFIX, byte => byte ^ 0x10));
			await rename(substitute, path);
		}
		if (caseName === 'explicitly released') {
			assert.equal(queue.cancelOffer(offer.id, owner), true);
			assert.equal(await store.release(offer.id, { owner }), true);
		}
		now += FIFTEEN_MINUTES;
		const claim = queue.claimReadableOffer(offer.id, owner);
		if (caseName === 'owner retired') {
			await started.promise;
			assert.equal(await queue.claimReadableOffer(offer.id, owner), false);
			ownerCurrent = false;
			assert.equal(queue.requeueOffers(owner), true);
			pending.resolve();
		}
		if (caseName === 'unchanged') {
			const renewed = await claim;
			assert.ok(renewed && renewed !== true);
			assert.notEqual(renewed.id, offer.id);
			assert.deepEqual(renewed.originalFile, originalFile);
			const protocol = createProtocolHandler({ rendererRoot: root, runtimeRoot: root, readCapabilities: store });
			const response = await protocol(new Request(renewed.url, { headers: { Range: 'bytes=0-5' } }));
			assert.equal(response.status, 206);
			assert.deepEqual(new Uint8Array(await response.arrayBuffer()), PCM_ARCHIVE_PREFIX);
			assert.equal(await store.release(renewed.id, { owner }), true);
		} else if (caseName === 'changed') {
			await assert.rejects(claim, { message: 'The selected Scape file changed before it could be opened. Open it again.' });
		} else {
			assert.equal(await claim, false);
		}
		assert.equal(await queue.claimReadableOffer(offer.id, owner), false);
		assert.equal(reopened, caseName === 'explicitly released' ? 0 : 1);
		if (registeredId) assert.equal(store.get(registeredId), null);
		assert.deepEqual(errors, []);
		if (caseName === 'owner retired') {
			const substitute = join(root, 'changed-after-renderer-retirement.sscape');
			await writeFile(substitute, Uint8Array.from(PCM_ARCHIVE_PREFIX, byte => byte ^ 0x20));
			await rename(substitute, path);
			ownerCurrent = true;
			owner = Object.freeze({});
			await queue.dispatch();
			assert.equal(offers.length, 1, 'trusted renderer reissue must still match the original file');
			assert.equal(errors.length, 1);
			assert.match(String(errors[0]), /selected Scape file changed/u);
			assert.deepEqual(releasedOriginals, [{ id: originalFile.id, owner }]);
		}
	} finally {
		pending.resolve();
		await store.dispose();
		await rm(root, { force: true, recursive: true });
	}
});
