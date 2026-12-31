/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { extractJob, readWorkflow } from './helpers/workflow-jobs.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('the timing-probe runner leaves teardown margin beyond the application deadline', async () => {
	const source = await readFile(resolve(ROOT, 'scripts/desktop-video-timing-probe-smoke.mjs'), 'utf8');
	assert.match(source, /DESKTOP_VIDEO_TIMING_PROBE_TIMEOUT_MS/u);
	assert.match(source, /DESKTOP_VIDEO_TIMING_PROBE_TIMEOUT_MS \+ 10_000/u);
	assert.match(source, /SOUNDSCAPER_VIDEO_TIMING_PROBE_RESULT/u);
	assert.match(source, /formatDesktopVideoTimingProbeEvidence/u);
	assert.equal(source.includes('}, 100_000);'), false);
});

test('desktop CI runs the packaged timing probe for selected release products on every maintained target', async () => {
	const workflow = await readWorkflow('desktop-preview.yml');
	const packageJob = extractJob(workflow, 'package');
	const linuxJob = extractJob(workflow, 'package-linux');
	for (const job of [packageJob, linuxJob]) {
		assert.match(job, /product: \$\{\{ fromJSON\(needs\.quality\.outputs\.release-products\) \}\}/u);
		assert.match(job, /runs-on: \$\{\{ matrix\.target\.runner \}\}/u);
	}
	assert.match(packageJob, /^ {4}steps: &desktop-package-steps$/mu);
	assert.match(linuxJob, /^ {4}steps: \*desktop-package-steps$/mu);
	assert.match(packageJob, /runner: windows-[\w.-]+\n\s+platform: win\n\s+arch: x64\b/u);
	assert.match(packageJob, /runner: windows-[\w.-]+\n\s+platform: win\n\s+arch: arm64\b/u);
	assert.match(packageJob, /runner: macos-[\w.-]+\n\s+platform: mac\n\s+arch: arm64\b/u);
	assert.match(linuxJob, /runner: ubuntu-[\w.-]+\n\s+platform: linux\n\s+arch: x64\b/u);
	assert.match(linuxJob, /runner: ubuntu-[\w.-]+\n\s+platform: linux\n\s+arch: arm64\b/u);
	const hardenedIndex = packageJob.indexOf('- name: Smoke the hardened packaged application');
	const timingIndex = packageJob.indexOf('- name: Probe packaged CFR and VFR timing persistence');
	const uploadTimingIndex = packageJob.indexOf('- name: Upload bounded timing-probe diagnostics');
	const directWavIndex = packageJob.indexOf('- name: Smoke packaged direct WAV, AIFF, BWF, and BW64 exports');
	const retainIndex = packageJob.indexOf('- name: Retain the verified runtime manifest');
	assert.ok(hardenedIndex >= 0);
	assert.ok(timingIndex > hardenedIndex);
	assert.ok(uploadTimingIndex > timingIndex);
	assert.ok(directWavIndex > uploadTimingIndex);
	assert.ok(retainIndex > timingIndex);
	const step = packageJob.slice(timingIndex, uploadTimingIndex);
	assert.doesNotMatch(step, /\n\s+if:/u);
	assert.doesNotMatch(step, /matrix\.product ==/u);
	assert.match(step, /run: npm run desktop:smoke:timing-probe/u);
	assert.match(step, /SOUNDSCAPER_SMOKE_ARCH: \$\{\{ matrix\.target\.arch \}\}/u);
	assert.match(step, /SOUNDSCAPER_SMOKE_XVFB: \$\{\{ runner\.os == 'Linux' && 'true' \|\| 'false' \}\}/u);
	assert.match(step, /SOUNDSCAPER_VIDEO_TIMING_PROBE_RESULT: \$\{\{ runner\.temp \}\}\/desktop-video-timing-probe-\$\{\{ matrix\.product \}\}-\$\{\{ matrix\.target\.platform \}\}-\$\{\{ matrix\.target\.arch \}\}\.json/u);
	const uploadStep = packageJob.slice(uploadTimingIndex, directWavIndex);
	assert.doesNotMatch(uploadStep, /\n\s+if:/u);
	assert.match(uploadStep, /actions\/upload-artifact@[a-f\d]+/u);
	assert.match(uploadStep, /name: desktop-video-timing-probe-\$\{\{ matrix\.product \}\}-\$\{\{ matrix\.target\.platform \}\}-\$\{\{ matrix\.target\.arch \}\}/u);
	assert.match(uploadStep, /if-no-files-found: error/u);
	assert.match(uploadStep, /retention-days: 14/u);
	assert.equal(workflow.match(/npm run desktop:smoke:timing-probe/gu)?.length, 1);
});
