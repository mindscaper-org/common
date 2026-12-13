/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';

import { assistanceRuntimeReleaseKey, fetchAssistanceRuntimeRelease,
	verifyAssistanceRuntimeRelease } from '../../desktop/assistance-runtime-release.ts';
import { validateDesktopAssistanceRuntimeDistribution } from './desktop-assistance-runtime-distribution-verification.mjs';
import { isR2JurisdictionHost } from './r2-client.mjs';

export function createSignedAssistanceRuntimeReleases(authority, signingKey) {
	const distribution = validateDesktopAssistanceRuntimeDistribution(authority);
	const native = JSON.parse(authority.nativeManifestBytes.toString('utf8'));
	const { manifests } = JSON.parse(authority.familyManifestBytes.toString('utf8'));
	const kokoro = JSON.parse(authority.kokoroManifestBytes.toString('utf8'));
	const privateKey = createPrivateKey(signingKey);
	return distribution.bundles.map((bundle) => {
		const { familyId, runtimeVersion } = bundle;
		const identity = { targetId: distribution.targetId, familyId, runtimeVersion };
		const manifest = familyId === 'sherpa-onnx-node' ? native : familyId === 'kokoro-g2p' ? kokoro : manifests[familyId];
		const payload = JSON.stringify({ schemaVersion: 1, targetId: identity.targetId, bundle, manifest });
		const bytes = Buffer.from(JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') }));
		verifyAssistanceRuntimeRelease(bytes, identity);
		return { identity, bundle, bytes, key: assistanceRuntimeReleaseKey(identity) };
	});
}

export async function publishSignedAssistanceRuntimeReleases({ releases, client }) {
	assert(client?.bucket === 'soundscaper-assets' && isR2JurisdictionHost(client.endpoint?.hostname, 'eu'),
		'Runtime releases must be published to the EU soundscaper-assets bucket.');
	// Validate every referenced archive before exposing any new release manifest.
	for (const { bundle } of releases) {
		const key = new URL(bundle.archive.url).pathname.slice(1);
		const response = await client.head(key);
		assert(response.status === 200 && Number(response.headers.get('content-length')) === bundle.archive.byteLength,
			`The published ${bundle.familyId} archive is unavailable or has the wrong length.`);
	}
	for (const { identity, key, bundle, bytes } of releases) {
		const response = await client.put(key, bytes, { contentType: 'application/json', cacheControl: 'no-store' });
		assert.equal(response.status, 200, `The ${identity.familyId} version manifest could not be published.`);
		const publicRelease = await fetchAssistanceRuntimeRelease(identity, fetch);
		assert.equal(publicRelease.bundle.archive.sha256, bundle.archive.sha256,
			`The public ${identity.familyId} version manifest differs from the publication.`);
	}
}

export async function verifyPublishedAssistanceRuntimeReleases(distribution) {
	for (const { familyId, runtimeVersion } of distribution.bundles) {
		const release = await fetchAssistanceRuntimeRelease({ targetId: distribution.targetId, familyId, runtimeVersion }, fetch);
		const response = await fetch(release.bundle.archive.url, { method: 'HEAD', redirect: 'error' });
		assert(response.ok && Number(response.headers.get('content-length')) === release.bundle.archive.byteLength,
			`The signed ${familyId} version points to an unavailable archive.`);
	}
}
