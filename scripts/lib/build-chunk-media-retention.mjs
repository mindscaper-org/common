/* SPDX-License-Identifier: AGPL-3.0-only */

// Shared storage interprets source roots, publication budgets and writer leases.
// Keep their contracts apart from project construction and timeline/effects;
// importing media custody must not instantiate an editor product.
/** @type {import('rolldown').CodeSplittingGroup[]} */
export const mediaRetentionChunkGroups = [{
	// Retention and both scalar resource facades share their exact extracted
	// custody kernel; no product, body reader or render authority is opened.
	name: 'editor-media-storage-contracts',
	test: /src[\\/]common[\\/](?:imaging[\\/]cube-lut-reference-contract\.ts|editor[\\/](?:(?:retention|project-lock)\.js|(?:alternative-source-references|session-snapshots|subprojects|track-playlist-records|project-schema-version|publication-byte-estimates|take-group-source-references|video-cube-lut-(?:profile-v1|project-references-(?:v1|current-v1))|video-source-characteristics|sequence-timecode|waveform-peak-contract|video-timing-asset-reference)\.ts|internal[\\/]video-cube-lut-project-references-kernel-v1\.ts))$/,
	priority: 99,
	minSize: 0,
	maxSize: 400_000,
	includeDependenciesRecursively: false,
}, {
	// Load the writable-stream fallback and full-Blob rollback only for an
	// OPFS mutation, leaving read-only inspection on the repository chunk.
	name: 'editor-opfs-mutations',
	test: /src[\\\\/]common[\\\\/]editor[\\\\/]storage[\\\\/]opfs-(?:async-repository|blob-write-plan|file-mutation|mutation-lock|sync-worker-runtime)\.ts$/,
	priority: 100,
	minSize: 0,
	maxSize: 400_000,
	includeDependenciesRecursively: false,
}, {
	// Storage opens the deletion cursors only when temporary cleanup runs.
	name: 'editor-chunk-cleanup',
	test: /src[\\/]common[\\/]editor[\\/]storage[\\/](?:chunk-token-references|encoded-capture-retention-references|media-asset-chunk-cleanup|source-chunk-cleanup|stale-chunk-query)\.ts$/,
	priority: 100,
	minSize: 0,
	maxSize: 400_000,
	includeDependenciesRecursively: false,
}, {
	// Replay checks physical packet bodies only when an acknowledged spool is read.
	name: 'editor-encoded-capture-read',
	test: /src[\\/]common[\\/]editor[\\/]storage[\\/]encoded-capture-spool-read\.ts$/,
	priority: 100,
	minSize: 0,
	maxSize: 400_000,
	includeDependenciesRecursively: false,
}, {
	// Ordered COW streams admit the key scans only when opening a PCM iterator.
	name: 'editor-pcm-chunk-scan',
	test: /src[\\/]common[\\/]editor[\\/]storage[\\/]source-chunk-scan\.ts$/,
	priority: 100,
	minSize: 0,
	maxSize: 400_000,
	includeDependenciesRecursively: false,
}, {
	// Only the registered startup owner inspects foreign database schemas.
	name: 'editor-media-namespace-recovery',
	test: /src[\\/]common[\\/]editor[\\/]storage[\\/](?:editor-media-storage-profile|media-asset-opfs-startup-namespace)\.ts$/,
	priority: 100,
	minSize: 0,
	maxSize: 400_000,
	includeDependenciesRecursively: false,
}, {
	// Open and authenticate retained chunk payloads only when a consumer requests media.
	name: 'editor-media-chunk-read',
	test: /src[\\/]common[\\/]editor[\\/]storage[\\/]media-asset-(?:binary-inspection|chunk-load)\.ts$/,
	priority: 100,
	minSize: 0,
	maxSize: 400_000,
	includeDependenciesRecursively: false,
}, {
	// Open ordered source traversal only when a consumer starts streaming PCM.
	name: 'editor-ordered-pcm-read',
	test: /src[\\/]common[\\/]editor[\\/]storage[\\/]ordered-source-pcm-reader\.ts$/,
	priority: 100,
	minSize: 0,
	maxSize: 400_000,
	includeDependenciesRecursively: false,
}, {
	// Imported sample-block maps open their reader on first playback.
	name: 'editor-sample-block-read',
	test: /src[\\/]common[\\/]editor[\\/]storage[\\/]sample-block-source-reader\.ts$/,
	priority: 100,
	minSize: 0,
	maxSize: 400_000,
	includeDependenciesRecursively: false,
}, {
	// Load the reusable staging buffer only when opening a streamed writer.
	name: 'editor-media-write-buffer',
	test: /src[\\/]common[\\/]editor[\\/]storage[\\/]media-asset-write-buffer\.ts$/,
	priority: 100,
	minSize: 0,
	maxSize: 400_000,
	includeDependenciesRecursively: false,
}, {
	// Original custody, byte publication and disposable derivatives borrow the
	// same generic repositories. Keep their exact storage closure separate from
	// linked audio/video readers and project/revision persistence.
	name: 'editor-media-custody-storage',
	test: new RegExp([/src[\\/]common[\\/]editor[\\/]storage[\\/](?:binary-(?:copy|derivative-cache-(?:pairs|records|repository))|derivative-cache-(?:entry|inventory|policy)|indexeddb-(?:backend|schema)|key-value-(?:canonical-comparison|repository)|linked-original-(?:binding|provisional-root-schema|schema)|linked-video-original-binding|media-asset-(?:blob-stream|chunk-(?:records|schema)|cleanup-error|disposal-repository|lifecycle-coordinator|load-repository|opfs-(?:directory-binding|startup-reconciliation)|owned-publication|path-staging|staged-sink|staging-(?:repository|schema)|write-(?:admission|publication|repository))|media-binary-reference-query|media-catalog-original-(?:inspection-repository|records|repair-(?:contract|publication|repository)|repository|schema)|media-content-(?:digest|provenance)|media-(?:records|repository)|memory-backend|opfs-(?:binary-inspection|pcm-(?:read-view|writer-lifecycle)|repository|sync-(?:repository-bridge|worker-client|worker-protocol|writer-adapters))|preference-snapshot-write|project-(?:storage-profile|store-defaults)|retention-session-guard|status|storage-(?:clone|record-projection)|video-derivative-(?:payload|relationship|repository)|video-proxy-(?:claim-(?:repository|staging-record)|cleanup-tombstone(?:-schema)?))\.ts$/.source, /src[\\/]common[\\/]media[\\/](?:content-digest|indexeddb)\.ts$/.source].join('|')),
	priority: 99,
	minSize: 0,
	maxSize: 400_000,
	includeDependenciesRecursively: false,
}];
