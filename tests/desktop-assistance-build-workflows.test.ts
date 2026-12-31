/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import { readRepositoryWorkflow } from './helpers/workflow-jobs.js';

const require = createRequire(import.meta.url);
const { load } = require('js-yaml') as { load: (source: string) => { jobs: Record<string, { 'timeout-minutes': unknown }> } };

for (const [repository, workflow, id, context, windowsBudget, otherBudget] of [
	['common', 'desktop-assistance-runtimes', 'prepare', 'fromJSON(inputs.target).platform', 180, 90],
	['common', 'desktop-preview', 'soundscaper-project-library-lease-matrix', 'matrix.target.platform', 240, 90],
	['common', 'update-ai-assets', 'publish', 'matrix.target.platform', 180, 90],
	['Soundscaper', 'soundscaper-professional-native-build', 'build', 'matrix.platform', 180, 120],
] as const) test(`${repository}/${workflow}/${id} uses separate Windows and non-Windows timeouts`, async () => {
	const source = await readRepositoryWorkflow(repository, `${workflow}.yml`);
	const job = load(source).jobs[id];
	assert.ok(job);
	assert.equal(job['timeout-minutes'], `\${{ ${context} == 'win' && ${windowsBudget} || ${otherBudget} }}`);
});

test('Windows preflights exercise real compiler descendant termination before runtime staging', async () => {
	const workflows = await Promise.all([
		readRepositoryWorkflow('common', 'quality-suites.yml'),
		readRepositoryWorkflow('Soundscaper', 'soundscaper-professional-native-build.yml'),
	]);
	for (const source of workflows) {
		const start = source.indexOf('- name: Verify Windows GPU CMake recipes');
		assert.ok(start > 0);
		const step = source.slice(start, source.indexOf('\n      - ', start + 1));
		assert.ok(step.includes('tests/desktop-assistance-build-process.test.ts'));
		assert.match(step, /--test-concurrency=1/u,
			'compiler fixtures must not compete with sibling fixture processes for Windows build resources');
	}
});
