/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';

import type { AudioEditorCommand } from '../../src/common/editor/commands/protocol.ts';
import {
	createTakeCycleRecordingRepositoryComposition,
	type TakeCyclePublishedProject,
} from '../../src/common/editor/controller/recording/internal/take-cycle/take-cycle-recording-repository-composition.ts';
import type { TakeCycleFinalizationRequest } from '../../src/common/editor/controller/recording/take-cycle-recording-service.ts';
import { EditorControllerLifetime, EditorProjectGeneration } from '../../src/common/editor/controller/shared/lifecycle.ts';
import { createEditorHistory, executeEditorCommand } from '../../src/common/editor/history.js';
import { createAudioTrack } from '../../src/common/editor/project-media-factory.ts';
import { createAudioEditorProjectV17, type AudioEditorProjectV17 } from '../../src/common/editor/project-v17.ts';
import { serializeScapeProjectDocument } from '../../src/common/editor/scape-project-document.ts';
import { createProjectStore } from '../../src/common/editor/storage.js';
import type { ProjectRepositoryPort } from '../../src/common/editor/storage/project-repository.ts';
import type { RawPcmSpoolRepository } from '../../src/common/editor/storage/raw-pcm-spool-repository.ts';
import type { SourceRepository } from '../../src/common/editor/storage/source-repository.ts';
import { TakeCycleRecoveryEnvelopeRepository } from '../../src/common/editor/storage/take-cycle-recovery-envelope-repository.ts';
import { packPlanarFloat32 } from '../../src/common/editor/wavpack/pcm.js';
import { createDigest as createScapeDigest, hex as scapeHex } from '../../src/common/media/bytes.ts';

export const NOW = '2026-08-12T12:00:00.000Z';
export const FIRST = Object.freeze([Float32Array.from({ length: 4 }, (_, index) => index / 8)]);
export const SECOND = Object.freeze([Float32Array.from({ length: 4 }, (_, index) => (index + 4) / 8)]);

interface Fixture {
	readonly base: AudioEditorProjectV17;
	readonly store: ReturnType<typeof createProjectStore>;
	readonly projects: ProjectRepositoryPort;
	readonly sources: SourceRepository;
	readonly rawPcmSpools: RawPcmSpoolRepository;
	readonly recovery: TakeCycleRecoveryEnvelopeRepository;
	readonly lifetime: EditorControllerLifetime;
	readonly generation: EditorProjectGeneration;
	readonly publications: TakeCyclePublishedProject[];
	readonly stageTokens: string[];
	history: ReturnType<typeof createEditorHistory>;
	readonly composition: ReturnType<typeof createTakeCycleRecordingRepositoryComposition>;
}

export async function compositionFixture(): Promise<Fixture> {
	const store = createProjectStore({
		indexedDB: null, preferOpfs: false, databaseName: uniqueName('cycle-composition'),
	});
	const projects = store.projectRepository as ProjectRepositoryPort;
	const sources = store.sourceRepository as SourceRepository;
	const rawPcmSpools = store.rawPcmSpoolRepository as RawPcmSpoolRepository;
	const recovery = new TakeCycleRecoveryEnvelopeRepository(store.analysisRepository);
	const base = createAudioEditorProjectV17({
		id: 'project-cycle', title: 'Cycle project', now: NOW,
		tracks: [
			createAudioTrack({ id: 'track-a', name: 'Vocal', clipIds: [] }),
			createAudioTrack({ id: 'track-b', name: 'Guitar', clipIds: [] }),
		],
		sequences: [{ id: 'main-sequence', trackIds: ['track-a', 'track-b'] }],
		primarySequenceId: 'main-sequence',
	});
	await projects.save(base);
	const lifetime = new EditorControllerLifetime();
	lifetime.markReady();
	const generation = new EditorProjectGeneration();
	generation.activate(base.id);
	const fixture = {
		base, store, projects, sources, rawPcmSpools, recovery, lifetime, generation,
		publications: [] as TakeCyclePublishedProject[],
		stageTokens: [] as string[],
		history: createEditorHistory(base),
	} as Fixture;
	Object.defineProperty(fixture, 'composition', { value: createComposition(fixture) });
	return fixture;
}

export function createComposition(
	fixture: Fixture,
	overrides: Readonly<Record<string, unknown>> = {},
): ReturnType<typeof createTakeCycleRecordingRepositoryComposition> {
	return createTakeCycleRecordingRepositoryComposition({
		lifetime: fixture.lifetime,
		recoveryRepository: fixture.recovery,
		projects: fixture.projects,
		sources: fixture.sources,
		captureProject: () => fixture.generation.capture(),
		assertProject: (token) => fixture.generation.assertCurrent(token),
		resolveLaneTarget: () => ({ sequenceId: 'main-sequence', trackId: 'track-a' }),
		describeSource: () => sourceDescription(),
		readPassChunks: async function* () { yield FIRST; yield SECOND; },
		createCompRegionId: ({ plan }) => `region-${plan.laneId}`,
		now: () => NOW,
		onStageReceipt: (receipt) => { fixture.stageTokens.push(receipt.sourceToken); },
		publishCurrentProject(publication) {
			fixture.publications.push(publication);
			if (!publication.command) {
				fixture.history = createEditorHistory(publication.target);
				return;
			}
			assert.equal(
				serializeScapeProjectDocument(fixture.history.present),
				serializeScapeProjectDocument(publication.base),
			);
			fixture.history = executeEditorCommand(
				fixture.history,
				publication.command as AudioEditorCommand,
				{ now: NOW },
			);
		},
		...overrides,
	});
}

export function sourceDescription() {
	return {
		name: 'Cycle take', sampleRate: 48_000, channelCount: 1,
		chunkFrames: 4, frameCount: 8,
	};
}

export function request(overrides: Readonly<Partial<{
	readonly envelopeId: string;
	readonly laneId: string;
	readonly takeId: string;
	readonly mediaId: string;
	readonly journalId: string;
}>> = {}): TakeCycleFinalizationRequest {
	const evidence = pcmEvidence([FIRST, SECOND]);
	const envelopeId = overrides.envelopeId ?? 'envelope-a';
	const laneId = overrides.laneId ?? 'lane-a';
	const takeId = overrides.takeId ?? 'take-a';
	const mediaId = overrides.mediaId ?? 'media-a';
	const journalId = overrides.journalId ?? 'journal-a';
	return {
		publicationGeneration: 7,
		lanes: [{
			envelopeId, groupId: 'group-cycle', laneId,
			loopStartSample: 100, loopEndSample: 108,
			captureSpans: [{ startSample: 100, endSample: 108 }], interrupted: false,
			publications: [{
				journalId, laneId, takeId, mediaId, ...evidence,
			}],
		}],
	};
}

export function pcmEvidence(chunks: readonly (readonly Float32Array[])[]) {
	const digest = createScapeDigest();
	let byteLength = 0;
	for (const channels of chunks) {
		const header = new Uint8Array(4);
		new DataView(header.buffer).setUint32(0, channels[0]!.length, true);
		const payload = new Uint8Array(packPlanarFloat32(channels));
		for (const bytes of [header, payload]) { digest.update(bytes); byteLength += bytes.byteLength; }
	}
	return { byteLength, sha256: scapeHex(digest.digest()) };
}

function uniqueName(prefix: string): string {
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
