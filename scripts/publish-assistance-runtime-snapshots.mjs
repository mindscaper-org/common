#!/usr/bin/env node
/* SPDX-License-Identifier: AGPL-3.0-only */

/** Publish version manifests for already published, committed runtime archives. */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { configureCiArtifactFetch } from './lib/ci-artifact-fetch.ts';
import { createSignedAssistanceRuntimeReleases, publishSignedAssistanceRuntimeReleases } from './lib/desktop-assistance-runtime-releases.mjs';
import { stageDesktopTestRuntimeSnapshot } from './lib/desktop-test-assistance-runtime-snapshots.mjs';
import { R2Client } from './lib/r2-client.mjs';

const root = resolve(import.meta.dirname, '..');
const snapshotRoot = resolve(root, 'config/desktop-test-assistance-runtime-snapshots');
const lock = JSON.parse(await readFile(`${snapshotRoot}.json`, 'utf8'));
const signingKey = process.env.ASSISTANCE_RUNTIME_SIGNING_KEY;
if (!signingKey) throw new Error('The runtime release signing key is missing.');
configureCiArtifactFetch();
const client = new R2Client({ environmentPrefix: 'R2_MODELS', defaultBucket: 'soundscaper-assets', label: 'runtime snapshot publisher' });
const temporary = await mkdtemp(join(tmpdir(), 'scape-published-runtime-snapshot-'));
try {
	for (const targetId of Object.keys(lock.targets)) {
		const outputRoot = join(temporary, targetId);
		await stageDesktopTestRuntimeSnapshot({ targetId, lock, snapshotRoot, outputRoot });
		const handoff = JSON.parse(await readFile(join(outputRoot, 'handoff.json'), 'utf8'));
		const [manifestBytes, nativeManifestBytes, familyManifestBytes, kokoroManifestBytes] = await Promise.all([
			'assistance-runtime-distribution.json', 'assistance-native-runtime-manifest.json',
			'assistance-runtime-family-supply-candidates.json', 'assistance-kokoro-g2p-runtime-manifest.json',
		].map((name) => readFile(join(outputRoot, 'config', name))));
		const releases = createSignedAssistanceRuntimeReleases({ targetId, receipt: handoff.assistanceRuntimeDistribution,
			manifestBytes, nativeManifestBytes, familyManifestBytes, kokoroManifestBytes }, signingKey);
		await publishSignedAssistanceRuntimeReleases({ releases, client });
		console.log(`Published and verified ${releases.length} version manifests for ${targetId}.`);
	}
} finally {
	await rm(temporary, { recursive: true, force: true });
}
