/* SPDX-License-Identifier: AGPL-3.0-only */

import type { ScapeArchiveEntry, ScapeAssetDescriptor } from '../scape/archive-envelope.ts';
import type { ScapeExpandedByteBudget } from '../scape/expanded-byte-budget.ts';
import { assertScapeOfflineAudioAsset } from './scape-offline-audio-asset-admission.ts';
import { SCAPE_OFFLINE_AUDIO_ENCODING } from './scape-offline-audio-asset-bytes.ts';
import { EXTERNAL_MEDIA_ENCODING, externalMediaForSource } from './desktop-external-media.ts';
import { SCAPE_PCM_AUDIO_ENCODING } from './scape-archive-media.ts';
import { isUnboundInterchangeAudioSource } from './audio-media-kind.ts';
import {
	normalizeProjectFeatureRequirements,
	type ProjectFeatureFallback,
	type ProjectFeatureRequirementsManifest,
} from './project-feature-requirements.ts';
import {
	classifyProjectSchemaIdentity,
	PROJECT_SCHEMA_VERSION,
	readProjectSchemaIdentity,
	type ProjectSchemaFamily,
} from './project-schema-identity.ts';

import {
	normalizeVideoTimingAssetReference,
	type VideoTimingAssetReference,
} from './video-timing-asset-reference.ts';

interface ScapeProjectWithSources {
	readonly schemaFamily?: unknown;
	readonly schemaVersion?: unknown;
	readonly featureRequirements?: unknown;
	readonly sources: readonly unknown[];
	readonly clips?: readonly unknown[];
	readonly tracks?: readonly unknown[];
	readonly sampleRate?: unknown;
	readonly sequences?: readonly Readonly<Record<string, unknown>>[];
	readonly primarySequenceId?: unknown;
}

interface ScapeManifestAssets {
	readonly assets: readonly ScapeAssetDescriptor[];
}

export type ScapeProjectFallbackClaim = ProjectFeatureFallback;

const NO_FALLBACK_CLAIMS: readonly ScapeProjectFallbackClaim[] = Object.freeze([]);
const NO_FALLBACK_SNAPSHOT: ScapeProjectFallbackSnapshot = Object.freeze({
	featureRequirements: null,
	claims: NO_FALLBACK_CLAIMS,
});

export interface ScapeProjectFallbackSnapshot {
	readonly featureRequirements: ProjectFeatureRequirementsManifest | null;
	readonly claims: readonly ScapeProjectFallbackClaim[];
}

export interface ScapeProjectAssetIndexOptions {
	readonly currentProjectSchemaFamily?: ProjectSchemaFamily;
	readonly currentProjectSchemaVersion?: number;
	readonly additionalSourceKinds?: readonly string[];
}

/**
 * Validates the source identity boundary after project admission and returns
 * the manifest descriptors keyed by their canonical project source IDs.
 */
export function indexScapeProjectAssets(
	project: unknown,
	manifest: ScapeManifestAssets,
	options: ScapeProjectAssetIndexOptions = {},
): ReadonlyMap<string, ScapeAssetDescriptor> {
	const identity = currentScapeAssetProjectIdentity(project, options);
	const sources = projectSources(project);
	const additionalSourceKinds = new Set(options.additionalSourceKinds ?? []);
	const canonicalSources = sources.filter((value) => {
		if (!value || typeof value !== 'object' || Array.isArray(value)) return true;
		const kind = (value as Record<string, unknown>).kind;
		return kind === 'audio' || kind === 'video' || !additionalSourceKinds.has(String(kind));
	});
	const sourceAssets = manifest.assets.filter(({ kind }) => kind === 'audio' || kind === 'video');
	if (canonicalSources.length !== sourceAssets.length) {
		throw new Error('The Scape project sources and manifest assets do not form a one-to-one mapping.');
	}
	const assetBySourceId = new Map<string, ScapeAssetDescriptor>();
	for (const asset of sourceAssets) {
		if (assetBySourceId.has(asset.sourceId)) {
			throw new Error(`Duplicate Scape source asset: ${asset.sourceId}.`);
		}
		assetBySourceId.set(asset.sourceId, asset);
	}

	const projectSourceIds = new Set<string>();
	for (const value of canonicalSources) {
		if (!value || typeof value !== 'object' || Array.isArray(value)) {
			throw new TypeError('The admitted Scape project contains an invalid source.');
		}
		const source = value as Record<string, unknown>;
		if (typeof source.id !== 'string' || !source.id) {
			throw new TypeError('The admitted Scape project contains an invalid source ID.');
		}
		if (source.kind !== 'audio' && source.kind !== 'video') {
			throw new TypeError(`Source ${source.id} has an unsupported kind.`);
		}
		if (projectSourceIds.has(source.id)) {
			throw new Error(`The admitted Scape project contains duplicate source ${source.id}.`);
		}
		projectSourceIds.add(source.id);
		const asset = assetBySourceId.get(source.id);
		if (!asset) throw new Error(`The Scape archive is missing source ${source.id}.`);
		if (source.kind !== asset.kind) {
			throw new Error(`Source ${source.id} has an incompatible asset kind.`);
		}
		if (asset.encoding === SCAPE_OFFLINE_AUDIO_ENCODING) assertScapeOfflineAudioAsset(source, asset);
		if (asset.encoding === EXTERNAL_MEDIA_ENCODING && !externalMediaForSource(source)) {
			throw new Error(`Source ${source.id} has no matching external media reference.`);
		}
		if (source.kind === 'video' && source.contentSha256 !== undefined && asset.encoding !== EXTERNAL_MEDIA_ENCODING) {
			if (typeof source.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(source.contentSha256)) {
				throw new TypeError(`Source ${source.id} has an invalid source content SHA-256.`);
			}
			if (asset.sha256 !== source.contentSha256) {
				throw new Error(`Source ${source.id} original asset digest does not match its source content SHA-256.`);
			}
		}
	}
	assertScapeProjectFallbackAssets(snapshotScapeProjectFallbackIntegrity(project, {
		currentProjectSchemaFamily: identity.schemaFamily,
		currentProjectSchemaVersion: identity.schemaVersion,
	}).claims, assetBySourceId);
	indexScapeProjectTimingAssets(project, manifest);
	return assetBySourceId;
}

export async function verifyScapeProjectAssets(
	project: unknown,
	manifest: ScapeManifestAssets,
	entryByName: ReadonlyMap<string, ScapeArchiveEntry>,
	budget: ScapeExpandedByteBudget,
	signal: AbortSignal | undefined,
	options: ScapeProjectAssetIndexOptions,
): Promise<ReadonlyMap<string, ScapeAssetDescriptor>> {
	const assets = indexScapeProjectAssets(project, manifest, options);
	for (const source of projectSources(project) as ReadonlyArray<Record<string, unknown>>) {
		const asset = assets.get(String(source.id));
		if (asset?.encoding === SCAPE_OFFLINE_AUDIO_ENCODING) {
			const { verifyScapeOfflineAudioAsset } = await import('./scape-offline-audio-asset.ts');
			await verifyScapeOfflineAudioAsset(source, asset, entryByName.get(asset.entry), budget, signal);
		}
	}
	return assets;
}

function scapePcmBackedInterchangeExtensions(source: Record<string, unknown>): Record<string, unknown> | null {
	if (!isUnboundInterchangeAudioSource(source)) return null;
	const extensions = source.opaqueExtensions;
	return { ...extensions, 'soundscaper.interchange': { ...extensions['soundscaper.interchange'], offline: false } };
}

/** A pre-reference archive can carry managed PCM beside a stale offline flag. */
export function markVerifiedScapePcmSourceAvailable(source: Record<string, unknown>): void {
	const extensions = scapePcmBackedInterchangeExtensions(source);
	if (extensions) source.opaqueExtensions = extensions;
}

/** Predict the admitted document for reuse. The caller still verifies the actual PCM. */
export function scapeProjectForUnchangedReopen(
	project: Record<string, unknown>,
	assetBySourceId: ReadonlyMap<string, ScapeAssetDescriptor>,
): Record<string, unknown> {
	const sources = projectSources(project);
	let normalized: unknown[] | undefined;
	for (const [index, value] of sources.entries()) {
		if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
		const source = value as Record<string, unknown>;
		const asset = typeof source.id === 'string' ? assetBySourceId.get(source.id) : undefined;
		if (asset?.kind !== 'audio' || asset.encoding !== SCAPE_PCM_AUDIO_ENCODING) continue;
		const extensions = scapePcmBackedInterchangeExtensions(source);
		if (!extensions) continue;
		normalized ??= [...sources];
		normalized[index] = { ...source, opaqueExtensions: extensions };
	}
	return normalized ? { ...project, sources: normalized } : project;
}

export function indexScapeProjectTimingAssets(
	project: unknown,
	manifest: ScapeManifestAssets,
): ReadonlyMap<string, ScapeAssetDescriptor> {
	const timingAssets = manifest.assets.filter(({ kind }) => kind === 'video-timing');
	const byStorageKey = new Map(timingAssets.map((asset) => [asset.sourceId, asset]));
	if (byStorageKey.size !== timingAssets.length) throw new Error('The Scape archive contains duplicate timing assets.');
	const referenced = new Set<string>();
	for (const value of projectSources(project)) {
		if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
		const source = value as Record<string, unknown>;
		if (source.kind !== 'video' || source.timingAsset == null) continue;
		if (!source.timingAsset || typeof source.timingAsset !== 'object' || Array.isArray(source.timingAsset)) {
			throw new TypeError(`Source ${String(source.id)} has an invalid timing reference.`);
		}
		const reference = source.timingAsset as Record<string, unknown>;
		const storageKey = String(reference.storageKey);
		const asset = byStorageKey.get(storageKey);
		if (!asset || asset.sha256 !== reference.sha256 || asset.size !== reference.byteLength
			|| asset.encoding !== reference.encoding) {
			throw new Error(`The Scape archive is missing the bound timing asset for source ${String(source.id)}.`);
		}
		referenced.add(storageKey);
	}
	if (referenced.size !== timingAssets.length) throw new Error('The Scape archive contains an unreferenced timing asset.');
	return byStorageKey;
}

/** Collect one reference per timing asset the sources name, refusing disagreement. */
export function indexScapeTimingReferences(
	sources: readonly { kind?: string, timingAsset?: unknown }[],
): ReadonlyMap<string, Readonly<VideoTimingAssetReference>> {
	const references = new Map<string, Readonly<VideoTimingAssetReference>>();
	for (const source of sources) {
		if (source?.kind !== 'video' || source.timingAsset == null) continue;
		const reference = normalizeVideoTimingAssetReference(source.timingAsset);
		const existing = references.get(reference.storageKey);
		if (existing && !sameScapeTimingBodyReference(existing, reference)) {
			throw new Error(`Video sources sharing timing asset ${reference.storageKey} have conflicting references.`);
		}
		if (!existing) references.set(reference.storageKey, reference);
	}
	return references;
}

/** Whether two references describe the same timing body, field for field. */
export function sameScapeTimingBodyReference(
	left: Readonly<VideoTimingAssetReference>, right: Readonly<VideoTimingAssetReference>,
): boolean {
	return left.encoding === right.encoding
		&& left.storageKey === right.storageKey
		&& left.sha256 === right.sha256
		&& left.byteLength === right.byteLength
		&& left.frameCount === right.frameCount
		&& left.timescale === right.timescale
		&& left.finalFrameDurationTicks === right.finalFrameDurationTicks;
}

/** Snapshots the bounded normalized fallback contract from the exact current project schema. */
export function snapshotScapeProjectFallbackIntegrity(
	project: unknown,
	options: ScapeProjectAssetIndexOptions = {},
): ScapeProjectFallbackSnapshot {
	if (!project || typeof project !== 'object' || Array.isArray(project)) {
		throw new TypeError('The admitted Scape project must be an object.');
	}
	const candidate = project as ScapeProjectWithSources;
	const identity = readProjectSchemaIdentity(candidate);
	const currentFamily = options.currentProjectSchemaFamily ?? identity.schemaFamily;
	if (classifyProjectSchemaIdentity(candidate, currentFamily).disposition !== 'current') {
		return NO_FALLBACK_SNAPSHOT;
	}
	assertBaselineSchemaVersion(options.currentProjectSchemaVersion);
	const sources = projectSources(project) as readonly Readonly<{ id?: unknown; kind?: unknown }>[];
	const clips = Array.isArray(candidate.clips)
		? candidate.clips as readonly Readonly<Record<string, unknown>>[]
		: [];
	const tracks = Array.isArray(candidate.tracks)
		? candidate.tracks as readonly Readonly<Record<string, unknown>>[]
		: [];
	const manifest = normalizeProjectFeatureRequirements(candidate.featureRequirements, {
		sources,
		clips,
		tracks,
		schemaVersion: candidate.schemaVersion,
		sampleRate: candidate.sampleRate,
		sequences: candidate.sequences,
		primarySequenceId: candidate.primarySequenceId,
	});
	const claims = Object.freeze(manifest.requirements.flatMap((requirement) => (
		requirement.disposition === 'rendered-fallback' && requirement.fallback
			? [Object.freeze({ ...requirement.fallback })]
			: []
	)));
	return Object.freeze({ featureRequirements: manifest, claims });
}

function currentScapeAssetProjectIdentity(
	project: unknown,
	options: ScapeProjectAssetIndexOptions,
) {
	const identity = readProjectSchemaIdentity(project);
	const currentFamily = options.currentProjectSchemaFamily ?? identity.schemaFamily;
	assertBaselineSchemaVersion(options.currentProjectSchemaVersion);
	if (classifyProjectSchemaIdentity(project, currentFamily).disposition !== 'current') {
		throw new RangeError('Scape asset validation requires a current-family baseline project.');
	}
	return identity;
}

function assertBaselineSchemaVersion(value: number | undefined): void {
	if (value !== undefined && value !== PROJECT_SCHEMA_VERSION) {
		throw new TypeError(`The current Scape project schema version must be ${String(PROJECT_SCHEMA_VERSION)}.`);
	}
}

/** Binds serialized fallback claims to the completed canonical asset descriptors. */
export function assertScapeProjectFallbackAssets(
	claims: readonly ScapeProjectFallbackClaim[],
	assetBySourceId: ReadonlyMap<string, ScapeAssetDescriptor>,
): void {
	for (const claim of claims) {
		const asset = assetBySourceId.get(claim.sourceId);
		if (!asset) throw new Error(`The Scape archive is missing rendered fallback source ${claim.sourceId}.`);
		if (asset.encoding === SCAPE_OFFLINE_AUDIO_ENCODING) {
			throw new Error(`The Scape rendered fallback source ${claim.sourceId} must have available audio.`);
		}
		if (claim.kind !== asset.kind) {
			throw new Error(`Rendered fallback source ${claim.sourceId} kind does not match its Scape asset.`);
		}
		if (claim.sha256 !== asset.sha256) {
			throw new Error(`Rendered fallback source ${claim.sourceId} SHA-256 does not match its Scape asset.`);
		}
	}
}

function projectSources(project: unknown): readonly unknown[] {
	if (!project || typeof project !== 'object' || !Array.isArray((project as Partial<ScapeProjectWithSources>).sources)) {
		throw new TypeError('The admitted Scape project has invalid sources.');
	}
	return (project as ScapeProjectWithSources).sources;
}
