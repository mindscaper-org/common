/* SPDX-License-Identifier: AGPL-3.0-only */

import { LINKED_ORIGINAL_BINDING_SCHEMA_VERSION, type LinkedOriginalBindingInput } from '../../src/common/editor/storage/linked-original-binding.ts';
import { openDatabase } from '../../src/common/editor/storage/indexeddb-backend.ts';
import { LinkedOriginalRepository } from '../../src/common/editor/storage/linked-original-repository.ts';
import { LINKED_ORIGINAL_STORE_NAME } from '../../src/common/editor/storage/linked-original-schema.ts';
import { getMemoryDatabase } from '../../src/common/editor/storage/memory-backend.ts';
import { createInstrumentedIndexedDB } from './instrumented-indexeddb.js';

export const NOW = '2026-08-02T10:11:12.345Z';

export async function repositoryFixture(
	context: { after(callback: () => void): void } | undefined,
	label: string,
	backend: 'memory' | 'indexeddb',
	limits: Readonly<{
		maximumInventoryRecords?: number;
		maximumInventoryReferences?: number;
	}> = {},
) {
	const indexedDB = backend === 'indexeddb' ? createInstrumentedIndexedDB() : null;
	const databaseName = `linked-original-${label}-${Date.now()}-${Math.random()}`;
	const database = indexedDB
		? await openDatabase(indexedDB as unknown as IDBFactory, databaseName)
		: null;
	context?.after(() => { database?.close(); });
	const memory = getMemoryDatabase(databaseName);
	return {
		databaseName,
		indexedDB,
		memory,
		repository: new LinkedOriginalRepository({
			memory,
			database: async () => database,
		}, { ...deterministicOptions(), ...limits }),
		recordCount: () => indexedDB
			? indexedDB.recordCount(databaseName, LINKED_ORIGINAL_STORE_NAME)
			: memory.linkedVideoOriginalBindings.size,
	};
}

export function deterministicOptions() {
	let token = 0;
	return {
		now: () => new Date(NOW),
		createBindingToken: () => {
			token += 1;
			return `binding_token_${String(token).padStart(8, '0')}`;
		},
	};
}

export function audioInput(overrides: Partial<LinkedOriginalBindingInput> = {}): LinkedOriginalBindingInput {
	return {
		schemaVersion: LINKED_ORIGINAL_BINDING_SCHEMA_VERSION,
		kind: 'audio',
		projectId: 'project-audio',
		sourceId: 'source-audio',
		storageKey: 'storage-audio',
		locatorId: 'locator_audio_000000000001',
		locatorRevision: 'snapshot_audio_0000000001',
		mimeType: 'audio/wav',
		byteLength: 131_116,
		sha256: 'ab'.repeat(32),
		sourceShape: audioShape(),
		...overrides,
	} as LinkedOriginalBindingInput;
}

function audioShape() {
	return {
		frameCount: 32_768,
		channelCount: 2,
		sampleRate: 48_000,
		originalSampleRate: 48_000,
		sampleFormat: 'float32' as const,
		chunkFrames: 65_536,
	};
}
