/* SPDX-License-Identifier: AGPL-3.0-only */

import { compareCodeUnits } from '../code-unit-order.ts';
import { captureSpoolStableId as stableId } from './capture-spool-validation.ts';
import {
	normalizeFramescaperCaptureSessionManifest,
	type FramescaperCaptureSessionManifestV1,
	type FramescaperCaptureStreamManifestV1,
} from '../framescaper-capture-session-manifest.ts';
import {
	FramescaperCaptureSessionCreationRepository,
	hasFramescaperCaptureCreationKind,
	normalizeFramescaperCaptureSessionCreation,
	type FramescaperCaptureSessionCreationV1,
} from './framescaper-capture-session-creation-repository.ts';
import {
	framescaperCaptureManifestKey as manifestKey,
	framescaperCaptureManifestGlobalPrefix,
	framescaperCaptureManifestProjectPrefix as projectPrefix,
	type FramescaperCaptureManifestKeyValuePort,
} from './framescaper-capture-manifest-storage-contract.ts';
import { sameJsonRepresentation } from '../../foundation/json-representation.ts';

export type { FramescaperCaptureManifestKeyValuePort } from './framescaper-capture-manifest-storage-contract.ts';

export type {
	FramescaperCaptureCreationStreamV1,
	FramescaperCaptureSessionCreationV1,
	FramescaperEncodedCaptureCreationStreamV1,
	FramescaperRawPcmCaptureCreationStreamV1,
} from './framescaper-capture-session-creation-repository.ts';

/** Durable, CAS-forward capture sessions stored in the existing analysis domain. */
export class FramescaperCaptureSessionManifestRepository {
	readonly #values: FramescaperCaptureManifestKeyValuePort;
	readonly #creations: FramescaperCaptureSessionCreationRepository;

	constructor(values: FramescaperCaptureManifestKeyValuePort) {
		this.#values = values;
		this.#creations = new FramescaperCaptureSessionCreationRepository(values);
	}

	async load(projectIdValue: string, sessionIdValue: string): Promise<FramescaperCaptureSessionManifestV1 | null> {
		const projectId = stableId(projectIdValue, 'Framescaper capture projectId');
		const sessionId = stableId(sessionIdValue, 'Framescaper capture sessionId');
		const value = await this.#values.get(manifestKey(projectId, sessionId));
		if (value === undefined || value === null) return null;
		if (hasFramescaperCaptureCreationKind(value)) {
			normalizeFramescaperCaptureSessionCreation(value);
			return null;
		}
		const manifest = normalizeFramescaperCaptureSessionManifest(value);
		if (manifest.projectFence.projectId !== projectId || manifest.sessionId !== sessionId) {
			throw new Error('Framescaper capture manifest key ownership changed.');
		}
		return manifest;
	}

	async listProject(projectIdValue: string): Promise<readonly FramescaperCaptureSessionManifestV1[]> {
		const projectId = stableId(projectIdValue, 'Framescaper capture projectId');
		const records = await this.#values.listByPrefix(projectPrefix(projectId));
		const manifests = records.flatMap(({ key, value }) => {
			const manifest = inventoryManifest(key, value, projectId);
			return manifest ? [manifest] : [];
		});
		return sortInventory(manifests);
	}

	async listProjects(projectIds: readonly string[]): Promise<readonly FramescaperCaptureSessionManifestV1[]> {
		if (projectIds.length === 0) return Object.freeze([]);
		if (!this.#values.listByPrefixGroups || projectIds.length === 1) {
			const manifests: FramescaperCaptureSessionManifestV1[] = [];
			for (const projectId of projectIds) manifests.push(...await this.listProject(projectId));
			return Object.freeze(manifests);
		}
		const keys = new Map(projectIds.map((value) => {
			const projectId = stableId(value, 'Framescaper capture projectId');
			return [projectPrefix(projectId), { projectId, manifests: [] as FramescaperCaptureSessionManifestV1[] }] as const;
		}));
		const globalPrefix = framescaperCaptureManifestGlobalPrefix();
		const keyGroup = (key: string) => key.slice(0, key.indexOf(':', globalPrefix.length) + 1);
		const records = await this.#values.listByPrefixGroups(globalPrefix, (key) => {
			const group = keyGroup(key);
			return keys.has(group) ? group : null;
		});
		for (const { key, value } of records) {
			const group = keys.get(keyGroup(key));
			if (!group) throw new Error('Framescaper capture inventory contains an unlisted project.');
			const manifest = inventoryManifest(key, value, group.projectId);
			if (manifest) group.manifests.push(manifest);
		}
		return Object.freeze([...keys.values()].flatMap(({ manifests }) => sortInventory(manifests)));
	}

	async create(value: unknown): Promise<FramescaperCaptureSessionManifestV1> {
		const manifest = normalizeFramescaperCaptureSessionManifest(value);
		if (!await this.#values.putIfAbsent(
			manifestKey(manifest.projectFence.projectId, manifest.sessionId),
			manifest,
		)) {
			throw new Error(`Framescaper capture session ${manifest.sessionId} already exists.`);
		}
		return manifest;
	}

	async publishCreation(
		expectedValue: unknown,
		value: unknown,
	): Promise<FramescaperCaptureSessionManifestV1> {
		return this.#creations.publishCreation(expectedValue, value);
	}

	async replace(
		expectedValue: unknown,
		nextValue: unknown,
	): Promise<FramescaperCaptureSessionManifestV1> {
		const expected = normalizeFramescaperCaptureSessionManifest(expectedValue);
		const next = normalizeFramescaperCaptureSessionManifest(nextValue);
		assertForwardTransition(expected, next);
		if (!await this.#values.replaceIfCurrent(
			manifestKey(expected.projectFence.projectId, expected.sessionId),
			expected,
			next,
		)) {
			throw new Error('The Framescaper capture session changed before replacement.');
		}
		return next;
	}

	async remove(expectedValue: unknown): Promise<void> {
		const expected = normalizeFramescaperCaptureSessionManifest(expectedValue);
		if (!await this.#values.deleteIfCurrent(
			manifestKey(expected.projectFence.projectId, expected.sessionId),
			expected,
		)) {
			throw new Error('The Framescaper capture session changed before removal.');
		}
	}

	async loadCreation(
		projectIdValue: string,
		sessionIdValue: string,
	): Promise<FramescaperCaptureSessionCreationV1 | null> {
		return this.#creations.loadCreation(projectIdValue, sessionIdValue);
	}

	async listProjectCreations(
		projectIdValue: string,
	): Promise<readonly FramescaperCaptureSessionCreationV1[]> {
		return this.#creations.listProjectCreations(projectIdValue);
	}

	async listCreations(): Promise<readonly FramescaperCaptureSessionCreationV1[]> {
		return this.#creations.listCreations();
	}

	async createCreation(value: unknown): Promise<FramescaperCaptureSessionCreationV1> {
		return this.#creations.createCreation(value);
	}

	async replaceCreation(
		expectedValue: unknown,
		nextValue: unknown,
	): Promise<FramescaperCaptureSessionCreationV1> {
		return this.#creations.replaceCreation(expectedValue, nextValue);
	}

	async removeCreation(expectedValue: unknown): Promise<void> {
		await this.#creations.removeCreation(expectedValue);
	}
}

function inventoryManifest(key: string, value: unknown, projectId: string): FramescaperCaptureSessionManifestV1 | null {
	if (hasFramescaperCaptureCreationKind(value)) {
		normalizeFramescaperCaptureSessionCreation(value);
		return null;
	}
	const manifest = normalizeFramescaperCaptureSessionManifest(value);
	if (manifest.projectFence.projectId !== projectId || key !== manifestKey(projectId, manifest.sessionId)) {
		throw new Error('Framescaper capture inventory contains foreign project ownership.');
	}
	return manifest;
}

function sortInventory(manifests: FramescaperCaptureSessionManifestV1[]): readonly FramescaperCaptureSessionManifestV1[] {
	return Object.freeze(manifests.sort((left, right) => compareCodeUnits(left.sessionId, right.sessionId)));
}

function assertForwardTransition(
	expected: FramescaperCaptureSessionManifestV1,
	next: FramescaperCaptureSessionManifestV1,
): void {
	if (JSON.stringify(contractProjection(expected)) !== JSON.stringify(contractProjection(next))) {
		throw new Error('A Framescaper capture transition cannot change durable session ownership.');
	}
	if (!stateCanTransition(expected.state, next.state)) {
		throw new Error(`Framescaper capture state cannot move backward from ${expected.state} to ${next.state}.`);
	}
	if (next.updatedAt < expected.updatedAt) {
		throw new Error('Framescaper capture update time cannot move backward.');
	}
	assertPauseSpansForward(expected, next);
	assertRecoveryDecisionForward(expected, next);
	expected.streams.forEach((stream, index) => assertStreamForward(
		stream,
		next.streams[index]!,
		expected.state === 'capturing',
	));
}

function contractProjection(manifest: FramescaperCaptureSessionManifestV1): unknown {
	return {
		version: manifest.version,
		sessionId: manifest.sessionId,
		generation: manifest.generation,
		projectFence: manifest.projectFence,
		origin: manifest.origin,
		monotonicOriginMicroseconds: manifest.clock.monotonicOriginMicroseconds,
		createdAt: manifest.createdAt,
		streams: manifest.streams.map((stream) => ({
			streamId: stream.streamId,
			role: stream.role,
			required: stream.required,
			storage: stream.storage.kind === 'encoded-media'
				? {
					kind: stream.storage.kind,
					spoolId: stream.storage.spoolId,
					spoolToken: stream.storage.spoolToken,
					sourceId: stream.storage.sourceId,
					mimeType: stream.storage.mimeType,
				}
				: {
					kind: stream.storage.kind,
					spoolId: stream.storage.spoolId,
					spoolToken: stream.storage.spoolToken,
					sourceId: stream.storage.sourceId,
					sampleRate: stream.storage.sampleRate,
					channelCount: stream.storage.channelCount,
				},
		})),
	};
}

function stateCanTransition(
	from: FramescaperCaptureSessionManifestV1['state'],
	to: FramescaperCaptureSessionManifestV1['state'],
): boolean {
	if (from === to) return true;
	const transitions: Readonly<Record<typeof from, readonly typeof to[]>> = {
		capturing: ['sealed', 'discarded'],
		sealed: ['finalizing', 'discarded'],
		finalizing: ['published', 'discarded'],
		published: ['committed'],
		committed: [],
		discarded: [],
	};
	return transitions[from].includes(to);
}

function assertPauseSpansForward(
	expected: FramescaperCaptureSessionManifestV1,
	next: FramescaperCaptureSessionManifestV1,
): void {
	const prefix = next.clock.pauseSpans.slice(0, expected.clock.pauseSpans.length);
	if (JSON.stringify(prefix) !== JSON.stringify(expected.clock.pauseSpans)) {
		throw new Error('Framescaper capture pause evidence cannot move backward.');
	}
	if (expected.state !== 'capturing'
		&& next.clock.pauseSpans.length !== expected.clock.pauseSpans.length) {
		throw new Error('A sealed Framescaper capture cannot change its pause evidence.');
	}
}

function assertRecoveryDecisionForward(
	expected: FramescaperCaptureSessionManifestV1,
	next: FramescaperCaptureSessionManifestV1,
): void {
	if (expected.recoveryDecision !== null && next.recoveryDecision !== expected.recoveryDecision) {
		throw new Error('A Framescaper capture recovery decision cannot change.');
	}
}

function assertStreamForward(
	expected: FramescaperCaptureStreamManifestV1,
	next: FramescaperCaptureStreamManifestV1,
	prefixMayAdvance: boolean,
): void {
	if (!playabilityCanTransition(expected.playability, next.playability)) {
		throw new Error('Framescaper capture playability evidence cannot move backward.');
	}
	const timingChanged = JSON.stringify(expected.timing) !== JSON.stringify(next.timing);
	if (!prefixMayAdvance && timingChanged) {
		throw new Error('A sealed Framescaper capture cannot change its presentation timing.');
	}
	if (expected.timing.firstPresentationMicroseconds !== null
		&& next.timing.firstPresentationMicroseconds !== expected.timing.firstPresentationMicroseconds) {
		throw new Error('Framescaper capture first presentation timing cannot change.');
	}
	if (timingChanged && expected.timing.lastPresentationEndMicroseconds !== null
		&& next.timing.lastPresentationEndMicroseconds! <= expected.timing.lastPresentationEndMicroseconds) {
		throw new Error('Framescaper capture presentation timing cannot move backward.');
	}
	const expectedPrefix = storagePrefix(expected);
	const nextPrefix = storagePrefix(next);
	if (!prefixMayAdvance && !sameJsonRepresentation(expectedPrefix, nextPrefix)) {
		throw new Error('A sealed acknowledged prefix cannot change.');
	}
	for (let index = 0; index < expectedPrefix.length; index += 1) {
		if (nextPrefix[index]! < expectedPrefix[index]!) {
			throw new Error('A Framescaper capture acknowledged prefix cannot move backward.');
		}
	}
	const deltas = nextPrefix.map((value, index) => value - expectedPrefix[index]!);
	if (deltas.some((value) => value > 0) && !deltas.every((value) => value > 0)) {
		throw new Error('Framescaper capture acknowledged-prefix geometry changed inconsistently.');
	}
	const storageAdvanced = deltas.some((value) => value > 0);
	if (storageAdvanced !== timingChanged) {
		throw new Error('Framescaper capture presentation timing must advance with its storage prefix.');
	}
}

function storagePrefix(stream: FramescaperCaptureStreamManifestV1): readonly number[] {
	return stream.storage.kind === 'encoded-media'
		? [stream.storage.packetCount, stream.storage.chunkCount, stream.storage.byteLength]
		: [stream.storage.frameCount, stream.storage.chunkCount];
}

function playabilityCanTransition(
	from: FramescaperCaptureStreamManifestV1['playability'],
	to: FramescaperCaptureStreamManifestV1['playability'],
): boolean {
	return from === to || from === 'unknown';
}
