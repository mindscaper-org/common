/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { extractJob, readWorkflow } from './helpers/workflow-jobs.js';
import { readSoundscaperStableQualification } from './helpers/soundscaper-stable-qualification.js';

const { load } = createRequire(import.meta.url)('js-yaml');

async function desktopFixtureWorkflows() {
	const stable = await readSoundscaperStableQualification();
	return [
		{ source: await readWorkflow('quality-suites.yml'), producer: 'build', scoped: true, coverage: 'true' },
		{ source: await readWorkflow('desktop-preview.yml'), producer: 'build', scoped: false, coverage: 'false' },
		{ source: stable.suites, producer: stable.delegated ? 'build' : 'source', scoped: stable.delegated, coverage: 'true' },
	];
}

test('each workflow compiles the desktop test runtime once and shares authenticated private-copy input across consuming execution slots', async () => {
	for (const { source, producer, scoped } of await desktopFixtureWorkflows()) {
		assert.match(extractJob(source, producer), /uses: \.\/\.github\/actions\/prepare-desktop-runtime-test-fixture/u);
		const consumers = extractJob(source, 'tests');
		const prefix = scoped ? '${{ inputs.scope }}-' : '';
		assert.ok(consumers.includes(`name: node-desktop-runtime-fixture-${prefix}\${{ github.sha }}`));
		if (prefix) assert.ok(extractJob(source, producer).includes(`artifact-name: node-desktop-runtime-fixture-${prefix}\${{ github.sha }}`));
		assert.match(consumers, /if: steps\.test-prerequisites\.outputs\.desktop_runtime == 'true'/u);
		assert.match(consumers, /--desktop-runtime-fixture=\.wrangler\/node-desktop-runtime-fixture/u);
	}
	const action = await readFile(new URL('../.github/actions/prepare-desktop-runtime-test-fixture/action.yml', import.meta.url), 'utf8');
	assert.match(action, /node scripts\/prepare-node-desktop-runtime-artifact\.mjs/u);
	assert.match(action, /node scripts\/compact-v8-coverage\.mjs coverage\/v8-desktop-fixture coverage\/shards\/desktop-runtime-fixture\.json/u);
	assert.match(action, /name: \$\{\{ inputs\.coverage-prefix \}\}desktop-runtime-fixture/u);
	assert.match(action, /include-hidden-files: true/u);
});

test('only workflows with a coverage union collect and upload desktop fixture coverage', async () => {
	const action = load(await readFile(new URL('../.github/actions/prepare-desktop-runtime-test-fixture/action.yml', import.meta.url), 'utf8'));
	assert.equal(action.inputs['collect-coverage'].default, 'true');
	for (const { source, producer, coverage } of await desktopFixtureWorkflows()) {
		const workflow = load(source);
		const prepare = workflow.jobs[producer].steps.find(step => step.uses === './.github/actions/prepare-desktop-runtime-test-fixture');
		assert.ok(prepare, workflow.name);
		assert.equal(prepare.with?.['collect-coverage'] ?? action.inputs['collect-coverage'].default, coverage, workflow.name);
	}
	const compile = action.runs.steps.find(step => step.run === 'node scripts/prepare-node-desktop-runtime-artifact.mjs');
	assert.equal(compile.env.NODE_V8_COVERAGE,
		"${{ inputs.collect-coverage == 'true' && format('{0}/coverage/v8-desktop-fixture', github.workspace) || '' }}");
	const coverage = action.runs.steps.filter(step => step.run?.includes('compact-v8-coverage.mjs')
		|| step.with?.name === '${{ inputs.coverage-prefix }}desktop-runtime-fixture');
	assert.equal(coverage.length, 2);
	for (const step of coverage) assert.equal(step.if, "inputs.collect-coverage == 'true'");
	assert.equal(action.inputs['artifact-name'].default, 'node-desktop-runtime-fixture-${{ github.sha }}');
	const fixture = action.runs.steps.find(step => step.with?.name === '${{ inputs.artifact-name }}');
	assert.ok(fixture, 'the shared runtime remains available without coverage');
	assert.equal(fixture.if, undefined);
});
