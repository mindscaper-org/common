/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';

import { readCommonWorkflow, readWorkflow as readWorkflowText } from './helpers/workflow-jobs.js';

interface WorkflowStep {
	name?: string;
	if?: string;
	run?: string;
	uses?: string;
	with?: Record<string, unknown>;
	env?: Record<string, string>;
}

interface WorkflowJob {
	uses?: string;
	needs?: string | string[];
	if?: string;
	steps?: WorkflowStep[];
	with?: Record<string, unknown>;
	env?: Record<string, string>;
	strategy?: { matrix?: { target?: Record<string, string>[] } };
}

interface Workflow {
	on: { workflow_call?: { inputs?: Record<string, { required?: boolean; default?: unknown }> } };
	jobs: Record<string, WorkflowJob>;
}

const require = createRequire(import.meta.url);
const { load } = require('js-yaml') as { load: (source: string) => unknown };
const handoffRoot = '${{ github.workspace }}/.native-build/assistance-runtime-handoff';
const archiveCache = '${{ github.workspace }}/.native-build/assistance-runtime-handoff-cache';

async function readWorkflow(name: string, common = false): Promise<Workflow> {
	return load(await (common ? readCommonWorkflow : readWorkflowText)(`${name}.yml`)) as Workflow;
}

function getJob(workflow: Workflow, id: string): WorkflowJob {
	const job = workflow.jobs[id];
	assert.ok(job, `missing workflow job ${id}`);
	return job;
}

function dependencies(job: WorkflowJob): string[] {
	return typeof job.needs === 'string' ? [job.needs] : job.needs ?? [];
}

function artifactStep(job: WorkflowJob, action: 'upload' | 'download', name: string): WorkflowStep {
	const step = job.steps?.find(candidate => candidate.uses?.startsWith(`actions/${action}-artifact@`)
		&& typeof candidate.with?.name === 'string' && candidate.with.name.includes(name));
	assert.ok(step, `missing ${action} of ${name}`);
	return step;
}

function preparationStep(job: WorkflowJob): WorkflowStep {
	const step = job.steps?.find(candidate => /(?:desktop:prepare|scripts\/desktop-prepare\.mjs)/u.test(candidate.run ?? ''));
	assert.ok(step, 'the packaged consumer must prepare its desktop runtime');
	return step;
}

function assertOfflineInputs(job: WorkflowJob, metadataName: string): void {
	const metadata = artifactStep(job, 'download', metadataName);
	const archives = artifactStep(job, 'download', 'assistance-runtime-archives');
	assert.equal(metadata.with?.path, handoffRoot);
	assert.equal(archives.with?.path, archiveCache,
		'early consumers need the exact local archive cache before anything is publicly published');
	const prepare = preparationStep(job);
	const steps = job.steps ?? [];
	assert.ok(steps.indexOf(metadata) < steps.indexOf(prepare));
	assert.ok(steps.indexOf(archives) < steps.indexOf(prepare));
	assert.equal({ ...job.env, ...prepare.env }.SOUNDSCAPER_ASSISTANCE_RUNTIME_HANDOFF_ROOT, handoffRoot);
}

test('the explicit asset update builds each selected target once and retains verified archives', async () => {
	const assets = await readWorkflow('update-ai-assets', true);
	const caller = getJob(assets, 'prepare');
	assert.equal(caller.uses, './.github/workflows/desktop-assistance-runtimes.yml');
	assert.equal(caller.with?.target, '${{ toJSON(matrix.target) }}');
	const reusable = await readWorkflow('desktop-assistance-runtimes');
	const producer = getJob(reusable, 'prepare');
	const preparers = producer.steps?.filter(step => /scripts\/prepare-assistance-runtimes\.mjs/u.test(step.run ?? ''));
	assert.ok(preparers);
	assert.equal(preparers.length, 1);
	assert.ok(producer.steps?.every(step => !/scripts\/desktop-prepare\.mjs|ci-build-os-audio-codec-host/u.test(step.run ?? '')),
		'the AI producer must not compile or stage unrelated application components');
	assert.equal(preparers[0]?.env?.SOUNDSCAPER_SOURCE_REVISION, '${{ github.sha }}');
	const metadata = artifactStep(producer, 'upload', 'inputs.handoff-artifact-prefix');
	const archives = artifactStep(producer, 'upload', 'assistance-runtime-archives');
	assert.equal(metadata.with?.['if-no-files-found'], 'error');
	assert.equal(archives.with?.['if-no-files-found'], 'error');
	assert.equal(archives.with?.['compression-level'], 0, 'runtime archives are already compressed');
	assert.ok(producer.steps?.every(step => !JSON.stringify(step.env ?? {}).includes('secrets.R2_MODELS_')),
		'the early build does not receive publication credentials');
});

test('only explicit asset updates can publish runtimes or their signed versions', async () => {
	const preview = await readWorkflow('desktop-preview');
	assert.doesNotMatch(JSON.stringify(preview), /R2_MODELS_|publish-assistance-runtime-handoff|desktop:publish:assistance-runtimes/u);
	const workflow = await readWorkflow('update-ai-assets', true);
	assert.deepEqual(Object.keys(workflow.on).sort(), ['workflow_call', 'workflow_dispatch']);
	const publisher = getJob(workflow, 'publish');
	assert.ok(dependencies(publisher).includes('prepare'));
	artifactStep(publisher, 'download', 'prepared-assistance-runtime-handoff');
	artifactStep(publisher, 'download', 'assistance-runtime-archives');
	const publishing = publisher.steps?.find(step => step.run === 'npm run desktop:publish:assistance-runtimes');
	assert.equal(publishing?.env?.ASSISTANCE_RUNTIME_SIGNING_KEY, '${{ secrets.ASSISTANCE_RUNTIME_SIGNING_KEY }}');
	const snapshots = getJob(workflow, 'publish-snapshot-manifests');
	assert.match(snapshots.if ?? '', /inputs\.targets == 'snapshots-only'/u);
	assert.ok(snapshots.steps?.some(step => step.run === 'node scripts/publish-assistance-runtime-snapshots.mjs'));
});

test('preview professional harnesses use committed snapshots independently of fresh AI runtime builds', async () => {
	const preview = await readWorkflow('desktop-preview', true);
	const caller = getJob(preview, 'professional-native-build');
	assert.deepEqual(dependencies(caller), ['professional-native-source']);
	assert.equal(caller.with?.['source-cache-artifact'], 'desktop-professional-native-source-cache');
	assert.equal(caller.with?.['assistance-runtime-handoff-artifact-prefix'], undefined);
	const reusable = await readWorkflow('soundscaper-professional-native-build');
	const input = reusable.on.workflow_call?.inputs?.['assistance-runtime-handoff-artifact-prefix'];
	assert.ok(input);
	assert.notEqual(input.required, true, 'standalone builds still support the committed test snapshot');
	assert.equal(input.default, '');
	const actionPath = './.github/actions/prepare-soundscaper-native-harness';
	for (const id of ['build', 'build-macos']) {
		const harness = getJob(reusable, id).steps?.find(step => step.uses === actionPath);
		assert.ok(harness, `${id} must use the shared harness preparation`);
		assert.equal(harness.with?.['assistance-runtime-handoff-artifact-prefix'], '${{ inputs.assistance-runtime-handoff-artifact-prefix }}');
	}
	const source = await readFile(new URL(`../${actionPath}/action.yml`, import.meta.url), 'utf8');
	const { runs: harness } = load(source) as { runs: WorkflowJob };
	assertOfflineInputs(harness, 'inputs.assistance-runtime-handoff-artifact-prefix');
	const metadata = artifactStep(harness, 'download', 'inputs.assistance-runtime-handoff-artifact-prefix');
	const archives = artifactStep(harness, 'download', 'assistance-runtime-archives');
	assert.match(metadata.if ?? '', /inputs\.assistance-runtime-handoff-artifact-prefix/u);
	assert.equal(archives.if, metadata.if, 'metadata and archives are selected together');
	const snapshot = harness.steps?.find(step => step.run?.includes('scripts/stage-desktop-test-runtime-snapshot.mjs'));
	assert.ok(snapshot, 'standalone self-tests reuse the committed runtime snapshot');
	assert.match(snapshot.if ?? '', /inputs\.assistance-runtime-handoff-artifact-prefix\s*==\s*''/u);
	assert.notEqual(snapshot.if, metadata.if, 'fresh runtime authority must never use a stale snapshot fallback');
	const prepare = preparationStep(harness);
	assert.ok((harness.steps ?? []).indexOf(snapshot) < (harness.steps ?? []).indexOf(prepare));
	assert.equal(prepare.env?.SOUNDSCAPER_SOURCE_REVISION, '${{ github.sha }}');
	assert.equal(prepare.env?.SOUNDSCAPER_TEST_RUNTIME_SNAPSHOT, undefined,
		'only the conditional snapshot stage may select an older pinned runtime revision');
});

test('both packaged lease products use the published snapshot after quality and tests', async () => {
	const lease = getJob(await readWorkflow('desktop-preview', true), 'soundscaper-project-library-lease-matrix');
	assert.deepEqual(dependencies(lease), ['quality', 'tests']);
	const stage = lease.steps?.find(step => step.run === 'node scripts/stage-desktop-test-runtime-snapshot.mjs');
	assert.ok(stage);
	const prepare = preparationStep(lease);
	assert.ok((lease.steps ?? []).indexOf(stage) < (lease.steps ?? []).indexOf(prepare));
	assert.equal(prepare.env?.SOUNDSCAPER_ASSISTANCE_RUNTIME_HANDOFF_ROOT, handoffRoot);
	assert.equal(prepare.env?.SOUNDSCAPER_SOURCE_REVISION, '${{ github.sha }}');
	assert.match(prepare.run ?? '', /for product in soundscaper framescaper/u);
});
