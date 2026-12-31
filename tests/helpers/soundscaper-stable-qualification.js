/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { extractJob, readCommonWorkflow, readWorkflow } from './workflow-jobs.js';

const STABLE_WORKFLOW = 'soundscaper-stable-1.yml';

/** Follow the active stable tag workflow through its product-owned Quality caller. */
export async function readSoundscaperStableQualification() {
	const release = await readWorkflow(STABLE_WORKFLOW);
	// Common's retained split evidence still contains the original inline qualification.
	if (release.includes('\n  tests:\n')) return { release, suites: release, delegated: false };
	assert.match(extractJob(release, 'quality'), /^ {4}uses: \.\/\.github\/workflows\/quality\.yml$/mu);
	assert.match(extractJob(release, 'assemble'), /^ {4}needs: \[[^\]\n]*\bquality\b[^\]\n]*\]$/mu);
	const qualify = extractJob(await readWorkflow('quality.yml'), 'qualify');
	assert.match(qualify, /^ {4}uses: mindscaper-org\/common\/\.github\/workflows\/quality-suites\.yml@[a-f0-9]{40}$/mu);
	assert.match(qualify, /^ {6}scope: soundscaper$/mu);
	assert.match(qualify, /^ {6}repository_scope: true$/mu);
	return { release, suites: await readCommonWorkflow('quality-suites.yml'), delegated: true };
}

export async function readQualificationWorkflow(workflow) {
	return workflow === STABLE_WORKFLOW ? (await readSoundscaperStableQualification()).suites : readWorkflow(workflow);
}
