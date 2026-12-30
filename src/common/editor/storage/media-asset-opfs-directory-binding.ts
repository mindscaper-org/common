/* SPDX-License-Identifier: AGPL-3.0-only */

import { readClosedDomainField, readClosedDomainRecord } from '../../foundation/closed-domain-value.ts';
import { request } from '../../media/indexeddb.ts';
import type { MediaAssetStagingLeaseRecord } from './media-asset-staging-schema.ts';
import { isObjectValue } from '../../foundation/object-value.ts';

type BindingLease = Readonly<Pick<MediaAssetStagingLeaseRecord, 'leaseId' | 'sourceId' | 'path'>>;
export interface MediaAssetOpfsDirectoryBindingAdmission { readonly directory: FileSystemDirectoryHandle; }
export interface MediaAssetOpfsDirectoryBinding {
	readonly key: string;
	readonly value: Readonly<{ schemaVersion: 1; kind: 'media-asset-opfs-directory-binding';
		leaseId: string; sourceId: string; path: string; directoryHandle: unknown }>;
}
const directoryAdmissions = new WeakMap<object, Readonly<{ directory: FileSystemDirectoryHandle; compare: (candidate: unknown) => Promise<boolean> }>>();
const cloneRefusals = new WeakSet<object>();
const exceptionName = Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')!.get!;

/** Pin the genuine intrinsic for this operation, without invoking a caller's method. */
export async function captureMediaAssetOpfsDirectoryBinding(directory: FileSystemDirectoryHandle): Promise<Readonly<MediaAssetOpfsDirectoryBindingAdmission> | null> {
	let sameEntry: unknown;
	try { sameEntry = Object.getOwnPropertyDescriptor(globalThis.FileSystemHandle?.prototype ?? {}, 'isSameEntry')?.value; }
	catch { return null; }
	if (typeof sameEntry !== 'function') return null;
	const compareEntry = sameEntry;
	const compare = async (candidate: unknown): Promise<boolean> => {
		try { return await Reflect.apply(compareEntry, directory, [candidate]) === true; }
		catch { return false; }
	};
	if (!await compare(directory)) return null;
	const admission = Object.freeze({ directory });
	directoryAdmissions.set(admission, Object.freeze({ directory, compare }));
	return admission;
}

/** One immutable witness, atomically published with its new path lease before create. */
export async function addMediaAssetOpfsDirectoryBinding(
	settings: IDBObjectStore, lease: BindingLease, admission: Readonly<MediaAssetOpfsDirectoryBindingAdmission>,
): Promise<void> {
	const owner = directoryAdmissions.get(admission);
	if (!owner || !lease.path) throw new TypeError('An admitted native directory and exact path lease are required.');
	const value = Object.freeze({ schemaVersion: 1, kind: 'media-asset-opfs-directory-binding',
		leaseId: lease.leaseId, sourceId: lease.sourceId, path: lease.path, directoryHandle: owner.directory });
	try { await request(settings.add({ key: directoryBindingKey(lease), value })); }
	catch (error) {
		if (nativeDataCloneRefusal(error) && error !== null && typeof error === 'object') cloneRefusals.add(error);
		throw error;
	}
}

export function isMediaAssetOpfsDirectoryBindingCloneRefusal(value: unknown): boolean {
	return isObjectValue(value) && cloneRefusals.has(value);
}

/** A missing/unknown witness never adopts the old lease into the current directory. */
export async function readMediaAssetOpfsDirectoryBinding(settings: IDBObjectStore, lease: BindingLease): Promise<Readonly<MediaAssetOpfsDirectoryBinding> | null> {
	const raw: unknown = await request(settings.get(directoryBindingKey(lease)));
	try {
		const row = readClosedDomainRecord(raw, 'OPFS directory binding', ['key', 'value']);
		const key = readClosedDomainField(row, 'key', 'OPFS directory binding');
		const value = readClosedDomainRecord(readClosedDomainField(row, 'value', 'OPFS directory binding'), 'OPFS directory witness',
			['schemaVersion', 'kind', 'leaseId', 'sourceId', 'path', 'directoryHandle']);
		const directoryHandle = readClosedDomainField(value, 'directoryHandle', 'OPFS directory witness');
		if (key !== directoryBindingKey(lease) || readClosedDomainField(value, 'schemaVersion', 'OPFS directory witness') !== 1
			|| readClosedDomainField(value, 'kind', 'OPFS directory witness') !== 'media-asset-opfs-directory-binding'
			|| readClosedDomainField(value, 'leaseId', 'OPFS directory witness') !== lease.leaseId
			|| readClosedDomainField(value, 'sourceId', 'OPFS directory witness') !== lease.sourceId
			|| readClosedDomainField(value, 'path', 'OPFS directory witness') !== lease.path || !lease.path
			|| !directoryHandle || typeof directoryHandle !== 'object') return null;
		return Object.freeze({ key, value: Object.freeze({ schemaVersion: 1, kind: 'media-asset-opfs-directory-binding',
			leaseId: lease.leaseId, sourceId: lease.sourceId, path: lease.path, directoryHandle }) });
	} catch { return null; }
}

export async function matchesMediaAssetOpfsDirectoryBinding(
	admission: Readonly<MediaAssetOpfsDirectoryBindingAdmission>, binding: Readonly<MediaAssetOpfsDirectoryBinding>,
): Promise<boolean> {
	return await directoryAdmissions.get(admission)?.compare(binding.value.directoryHandle) ?? false;
}

/** Native identity is checked outside the TX under sole ownership; this immutable row's scalar identity is checked again inside it. */
export async function consumeMediaAssetOpfsDirectoryBinding(settings: IDBObjectStore, lease: BindingLease): Promise<boolean> {
	const binding = await readMediaAssetOpfsDirectoryBinding(settings, lease);
	if (!binding) return false;
	await request(settings.delete(binding.key));
	return true;
}

function directoryBindingKey(lease: BindingLease): string {
	return `audio-editor-opfs-directory-binding-v1:${lease.leaseId}`;
}

function nativeDataCloneRefusal(value: unknown): boolean {
	try { return Reflect.apply(exceptionName, value, []) === 'DataCloneError'; }
	catch { return false; }
}
