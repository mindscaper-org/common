/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	EDITOR_STORAGE_DATABASE_VERSION, SOURCE_CHUNK_GEOMETRY_INDEX_NAME, SOURCE_CHUNK_GEOMETRY_KEY_PATH, SOURCE_TOKEN_REFERENCE_INDEX_NAME,
} from './indexeddb-schema.ts';

import { ENCODED_CAPTURE_OPFS_PATH_INDEX, ENCODED_CAPTURE_TOKEN_INDEX } from './media-asset-chunk-schema.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';

type IndexProfile = Readonly<Record<string, readonly [boolean, string | readonly string[]]>>;
const PROFILE: Readonly<Record<string, readonly [string, IndexProfile]>> = {
	projects: ['id', {}], revisions: ['key', { projectId: [false, 'projectId'] }], settings: ['key', {}], analysis: ['key', {}],
	sources: ['id', { path: [false, 'path'] }], sourceChunks: ['key', { sourceToken: [false, 'sourceToken'] }],
	mediaAssets: ['sourceId', { mediaChunkToken: [false, 'mediaChunkToken'], path: [false, 'path'], sha256: [false, 'sha256'] }],
	mediaAssetChunks: ['key', { mediaChunkToken: [false, 'mediaChunkToken'] }],
	mediaAssetStaging: ['key', { kind: [false, 'kind'], mediaChunkToken: [true, 'mediaChunkToken'], path: [true, 'path'], expiresAt: [false, 'expiresAt'] }],
	linkedVideoOriginalBindings: ['key', { projectId: [false, 'projectId'] }], linkedOriginalProvisionalRoots: ['key', { projectId: [false, 'projectId'] }],
	videoDerivatives: ['key', { sourceId: [false, 'sourceId'], path: [false, 'path'] }],
	videoDerivativeCacheEntries: ['key', { sourceId: [false, 'sourceId'], path: [false, 'path'] }],
	catalogOriginalRoots: ['key', { assetId: [false, 'assetId'], scope: [false, 'scope'] }],
};
const SOURCE_INDEXES_V4: IndexProfile = {
	...PROFILE.sources![1],
	[SOURCE_TOKEN_REFERENCE_INDEX_NAME]: [false, SOURCE_TOKEN_REFERENCE_INDEX_NAME],
};

const ANALYSIS_INDEXES_V5: IndexProfile = {
	[ENCODED_CAPTURE_TOKEN_INDEX]: [false, ENCODED_CAPTURE_TOKEN_INDEX],
	[ENCODED_CAPTURE_OPFS_PATH_INDEX]: [false, ENCODED_CAPTURE_OPFS_PATH_INDEX],
};

const SOURCE_CHUNK_INDEXES_V6: IndexProfile = {
	...PROFILE.sourceChunks![1],
	[SOURCE_CHUNK_GEOMETRY_INDEX_NAME]: [false, SOURCE_CHUNK_GEOMETRY_KEY_PATH],
};

export const EDITOR_MEDIA_STORE_NAMES = Object.freeze(Object.keys(PROFILE));

export function hasEditorMediaStoreInventory(database: IDBDatabase): boolean {
	const { version, objectStoreNames } = database;
	return isSafeIntegerInRange(version, 2) && version <= EDITOR_STORAGE_DATABASE_VERSION
		&& objectStoreNames.length === EDITOR_MEDIA_STORE_NAMES.length
		&& EDITOR_MEDIA_STORE_NAMES.every(name => objectStoreNames.contains(name));
}

/** Match the exact stores and indexes appropriate to the database's native version. */
export function matchesEditorMediaStoreLayout(version: number, stores: Readonly<Record<string, IDBObjectStore>>): boolean {
	for (const [name, [keyPath, originalIndexes]] of Object.entries(PROFILE)) {
		const store = stores[name];
		const indexes = name === 'sourceChunks' && version >= 6 ? SOURCE_CHUNK_INDEXES_V6
			: name === 'analysis' && version >= 5 ? ANALYSIS_INDEXES_V5
			: name === 'sources' && version >= 4 ? SOURCE_INDEXES_V4 : originalIndexes;
		if (!store || store.keyPath !== keyPath || store.autoIncrement !== false || store.indexNames.length !== Object.keys(indexes).length) return false;
		for (const [name, [unique, expectedPath]] of Object.entries(indexes)) {
			if (!store.indexNames.contains(name)) return false;
			const index = store.index(name);
			const actualPath = index.keyPath;
			const pathMatches = typeof expectedPath === 'string' ? actualPath === expectedPath
				: Array.isArray(actualPath) && actualPath.length === expectedPath.length && expectedPath.every((part, i) => part === actualPath[i]);
			if (!pathMatches || index.unique !== unique || index.multiEntry) return false;
		}
	}
	return true;
}
