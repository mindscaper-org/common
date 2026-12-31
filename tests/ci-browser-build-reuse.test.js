/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { extractJob, readWorkflow } from './helpers/workflow-jobs.js';
import { readSoundscaperStableQualification } from './helpers/soundscaper-stable-qualification.js';

test('Stable 1 browser tests exercise the downloaded sites and complete Framescaper map evidence', async () => {
	const { suites, delegated } = await readSoundscaperStableQualification();
	const browser = extractJob(suites, 'browser');
	const producer = extractJob(suites, delegated ? 'build' : 'source');
	assert.match(browser, /run: npm run test:browser:built/u);
	assert.doesNotMatch(browser, /run: npm run test:browser\s*\n/u);
	const site = delegated ? 'verified-framescaper-site-build-${{ inputs.scope }}' : 'soundscaper-stable-1-framescaper-browser-site';
	const maps = delegated ? 'verified-framescaper-site-source-maps-${{ inputs.scope }}' : 'soundscaper-stable-1-framescaper-browser-source-maps';
	assert.ok(browser.includes(`name: ${site}\n`));
	assert.ok(browser.includes(`name: ${maps}\n`));
	assert.ok(producer.includes(`name: ${maps}\n`));
	const upload = producer.split(/\n {6}- /u).find(step => step.includes(`name: ${site}\n`));
	assert.match(upload ?? '', /include-hidden-files: true/u);
	if (delegated) {
		assert.match(browser, /SCAPE_BROWSER_PRODUCTS_PREPARED: '1'/u);
		assert.ok(browser.includes('name: verified-soundscaper-browser-site-build-${{ inputs.scope }}\n'));
	}
});

test('Stable 1 preflights the checked product site without rebuilding the independent handbook', async () => {
	const source = extractJob(await readWorkflow('soundscaper-stable-1.yml'), 'source');
	assert.match(source, /npm run check:static/u);
	assert.doesNotMatch(source, /npm run build:pages/u);
	assert.doesNotMatch(source, /stage-handbook-build|npm run docs:/u);
	assert.match(source, /node scripts\/check-cloudflare-assets\.mjs/u);
	assert.match(source, /node scripts\/preflight-pages-deploy\.mjs/u);
});

test('nightly target jobs select the target Node architecture and delegate npm caching', async () => {
	const job = extractJob(await readWorkflow('desktop-nightly-tests.yml'), 'package-with-tests');
	assert.match(job, /architecture: \$\{\{ matrix\.target\.node_arch \}\}\s+package-manager-cache: false/u);
	assert.doesNotMatch(job, /^\s+cache: npm$/mu);
	assert.match(job, /uses: \.\/\.github\/actions\/verified-node-dependencies\n\s+with:\n\s+scope: desktop-native/u);
});
