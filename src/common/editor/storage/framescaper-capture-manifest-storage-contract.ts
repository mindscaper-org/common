/* SPDX-License-Identifier: AGPL-3.0-only */

const MANIFEST_KEY_PREFIX = 'framescaper-capture-session-manifest-v1:';

export function framescaperCaptureManifestKey(projectId: string, sessionId: string): string {
	return `${framescaperCaptureManifestProjectPrefix(projectId)}${encodeURIComponent(sessionId)}`;
}

export function framescaperCaptureManifestGlobalPrefix(): string {
	return MANIFEST_KEY_PREFIX;
}

export function framescaperCaptureManifestProjectPrefix(projectId: string): string {
	return `${MANIFEST_KEY_PREFIX}${encodeURIComponent(projectId)}:`;
}

interface CaptureManifestKeyValueRecord {
	readonly key: string;
	readonly value: unknown;
}

type ManifestKeyValueInventory = readonly Readonly<CaptureManifestKeyValueRecord>[];

export interface FramescaperCaptureManifestKeyValuePort {
	get(key: string): PromiseLike<unknown> | unknown;
	putIfAbsent(key: string, value: unknown): PromiseLike<boolean> | boolean;
	putIfAbsentWhenCurrent?(
		fenceKey: string, expectedFence: unknown, key: string, value: unknown,
	): PromiseLike<boolean> | boolean;
	putIfAbsentAndUpdate?(
		key: string, value: unknown, inventoryKey: string,
		expectedInventory: unknown | undefined, nextInventory: unknown,
	): PromiseLike<boolean> | boolean;
	replaceIfCurrent(key: string, expected: unknown, replacement: unknown): PromiseLike<boolean> | boolean;
	deleteIfCurrent(key: string, expected: unknown): PromiseLike<boolean> | boolean;
	listByPrefix(prefix: string): PromiseLike<ManifestKeyValueInventory> | ManifestKeyValueInventory;
	listByPrefixGroups?(
		prefix: string, groupForKey: (key: string) => string | null,
	): PromiseLike<ManifestKeyValueInventory> | ManifestKeyValueInventory;
}
