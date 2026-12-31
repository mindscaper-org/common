/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { readWorkflow } from './helpers/workflow-jobs.js';
import { readSoundscaperStableQualification } from './helpers/soundscaper-stable-qualification.js';

for (const [workflow, referenceJobs, shardKind] of [
	['quality-suites.yml', 3, 'module-shard'], ['desktop-preview.yml', 1, '$TEST_SHARD_KIND'],
]) {
	test(`${workflow} restores reference downloads and authenticated Boost headers before provisioning`, async () => {
		assertTestDownloadCaches(await readWorkflow(workflow), referenceJobs, 1, shardKind);
	});
}

test('stable release restores reference downloads and authenticated Boost headers before provisioning', async () => {
	const { release, suites, delegated } = await readSoundscaperStableQualification();
	if (delegated) assertTestDownloadCaches(release, 1, 0, 'module-shard');
	assertTestDownloadCaches(suites, 3, 1, 'module-shard');
});

function assertTestDownloadCaches(source, expectedReferences, expectedBoost, shardKind) {
	const jobs = source.split(/\n {2}[a-z][a-z0-9-]*:\n/u).slice(1);
	let referenceJobs = 0;
	let boostJobs = 0;
	for (const job of jobs) {
		const provision = job.indexOf('run: npm run provision:interchange-conformance');
		if (provision >= 0) {
			referenceJobs += 1;
			const identity = job.indexOf('node scripts/provision-interchange-conformance.mjs --cache-key');
			const cache = job.indexOf('path: .wrangler/test-download-cache/interchange');
			assert.ok(identity >= 0 && cache > identity && provision > cache,
				'the actual Python ABI/tag identity must select the download cache before provisioning');
			assert.match(job, /steps\.interchange-cache-key\.outputs\.key/u);
			assert.match(job, /scripts\/lib\/interchange-download-cache\.mjs/u);
		}
		const boost = job.indexOf('run: node scripts/ci-provision-framescaper-boost.mjs');
		if (boost >= 0) {
			boostJobs += 1;
			const prerequisites = job.indexOf('id: test-prerequisites');
			const cache = job.indexOf('path: .wrangler/test-download-cache/boost');
			assert.ok(prerequisites >= 0 && cache > prerequisites && boost > cache);
			assert.ok(job.includes(`node scripts/ci-test-prerequisites.mjs --node-${shardKind}=\${{ matrix.shard }}`));
			for (const step of [cache, boost]) {
				assert.match(job.slice(0, step).split(/\n {6}- /u).at(-1), /if: steps\.test-prerequisites\.outputs\.boost == 'true'/u);
			}
			assert.match(job, /config\/boost-multiprecision-source-manifest\.json/u);
			assert.match(job, /scripts\/lib\/framescaper-boost-ci-cache\.mjs/u);
		}
	}
	assert.equal(referenceJobs, expectedReferences);
	assert.equal(boostJobs, expectedBoost);
	assert.equal((source.match(/id: interchange-cache-key/gu) ?? []).length, referenceJobs);
	assert.equal((source.match(/name: Restore authenticated Boost test headers/gu) ?? []).length, boostJobs);
}
