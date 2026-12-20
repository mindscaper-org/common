/* SPDX-License-Identifier: AGPL-3.0-only */

import type { ExactOriginalFileIdentity } from './original-file-identity.ts';

interface OpenDescriptor {
	readonly id: string;
	readonly url: string;
	readonly name: string;
	readonly readProfile: string;
	readonly size: number;
	readonly mimeType: string;
	readonly lastModified: number;
	readonly originalFile?: Readonly<{ id: string; name: string }>;
}

interface OriginalReadGrant {
	readonly path: string;
	readonly identity: ExactOriginalFileIdentity;
	readonly expired?: () => boolean;
}

interface ScapeOpenReadCapabilities {
	resolveOriginalFileGrant(id: string, options: { owner: object; observeScapeOpenOfferExpiry?: boolean }): PromiseLike<OriginalReadGrant | null>;
	registerScapeRangePath(path: string, options: { owner: object }): PromiseLike<OpenDescriptor>;
	release(id: string, options: { owner: object }): PromiseLike<boolean>;
}

export interface ReadableProjectOpenOffer {
	(isOfferCurrent: () => boolean): Promise<boolean | Readonly<{ descriptor: OpenDescriptor; discard(): PromiseLike<boolean> }>>;
	verifyReplacement(descriptor: OpenDescriptor, owner: object): Promise<void>;
}

export async function releasePendingProjectOpenRead(
	reads: Pick<ScapeOpenReadCapabilities, 'release'>,
	originals: { release(id: string, options: { owner: object }): unknown },
	id: string, owner: object, originalFile?: OpenDescriptor['originalFile'],
): Promise<boolean> {
	const [read, original] = await Promise.allSettled([
		Promise.resolve().then(() => reads.release(id, { owner })),
		Promise.resolve().then(() => originalFile && originals.release(originalFile.id, { owner })),
	]);
	if (read.status === 'rejected') {
		if (original.status === 'rejected') {
			throw new AggregateError([read.reason, original.reason], 'The pending project read and original file cleanup both failed.', { cause: read.reason });
		}
		throw read.reason;
	}
	if (original.status === 'rejected') throw original.reason;
	return read.value;
}

/** Stage owner-only continuity for the original OS-open intent before exposing its offer. */
export async function createScapeOpenOfferClaim({
	descriptor, owner, isCurrent, readCapabilities,
}: Readonly<{
	descriptor: OpenDescriptor;
	owner: object;
	isCurrent: () => boolean;
	readCapabilities: ScapeOpenReadCapabilities;
}>): Promise<ReadableProjectOpenOffer | undefined> {
	if (descriptor.readProfile !== 'scape-range-v1') return undefined;
	const original = await Promise.resolve(readCapabilities.resolveOriginalFileGrant(descriptor.id, { owner, observeScapeOpenOfferExpiry: true })).catch(() => null);
	if (!original?.expired) return undefined;
	const { expired, identity, path } = original;
	async function verifyReplacement(replacement: OpenDescriptor, replacementOwner: object): Promise<void> {
		const pinned = await readCapabilities.resolveOriginalFileGrant(replacement.id, { owner: replacementOwner });
		if (!pinned || !sameIdentity(identity, pinned.identity)) {
			throw new Error('The selected Scape file changed before it could be opened. Open it again.');
		}
	}
	const claim = async (isOfferCurrent: () => boolean) => {
		const active = () => isOfferCurrent() && isCurrent();
		if (!active()) return false;
		try {
			// A live claim renews the exact pinned handle through its normal owner.
			if (await readCapabilities.resolveOriginalFileGrant(descriptor.id, { owner })) return active();
		} catch (error) {
			if (!active()) return false;
			if (!expired()) throw error;
		}
		if (!active()) return false;
		if (!expired()) throw new Error('The selected Scape file is no longer available. Open it again.');
		// Expiration can retire the handle asynchronously. Rejoin it before
		// asking the same capacity owner for a new grant.
		try { await readCapabilities.release(descriptor.id, { owner }); }
		catch (error) { if (!active()) return false; throw error; }
		if (!active()) return false;
		let replacement: OpenDescriptor;
		try { replacement = await readCapabilities.registerScapeRangePath(path, { owner }); }
		catch (error) { if (!active()) return false; throw error; }
		const discard = () => readCapabilities.release(replacement.id, { owner });
		try {
			if (active()) await verifyReplacement(replacement, owner);
		} catch (error) {
			try { await discard(); }
			catch (cleanupError) {
				throw new AggregateError([error, cleanupError], 'The Scape open offer and replacement cleanup both failed.', { cause: cleanupError });
			}
			if (!active()) return false;
			throw error;
		}
		if (!active()) {
			await discard();
			return false;
		}
		return Object.freeze({
			descriptor: Object.freeze({ ...replacement, ...(descriptor.originalFile ? { originalFile: descriptor.originalFile } : {}) }),
			discard,
		});
	};
	return Object.assign(claim, { verifyReplacement });
}

function sameIdentity(left: ExactOriginalFileIdentity, right: ExactOriginalFileIdentity): boolean {
	return left.dev === right.dev && left.ino === right.ino && left.size === right.size
		&& left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}
