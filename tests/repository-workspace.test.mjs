/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { assembleWorkspace, materializeWorkspaceRevision } from '../.github/actions/assemble-workspace/main.mjs';
import { retryPinnedFetch } from '../.github/actions/assemble-workspace/git.mjs';
import { fixtureError } from './helpers/fixture-error.ts';
import { allocateTestTempDirectorySync } from './helpers/test-temp-directory.ts';
import { ensureTestFileParentSync } from './helpers/test-file-parent.ts';

function git(root, ...args) {
	return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
}

function write(root, file, source) {
	const path = join(root, file);
	ensureTestFileParentSync(path);
	writeFileSync(path, source);
}

function commit(root) {
	git(root, 'add', '.');
	git(root, '-c', 'user.name=Workspace', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture');
	return git(root, 'rev-parse', 'HEAD');
}

function fixture(context) {
	const sources = allocateTestTempDirectorySync('scape-workspace-');
	context.after(() => rmSync(sources, { recursive: true, force: true }));
	const pins = {};
	for (const name of ['common', 'Framescaper', 'Lightscaper', 'Motionscaper', 'Soundscaper']) {
		const repo = join(sources, name);
		mkdirSync(repo);
		git(repo, 'init', '-q');
		write(repo, `src/${name.toLowerCase()}/contract.ts`, `export const owner = '${name}';\n`);
		write(repo, '.github/workflows/quality.yml', `name: ${name}\n`);
		const revision = commit(repo);
		if (name !== 'Soundscaper') pins[name] = revision;
	}
	const root = join(sources, 'Soundscaper');
	write(root, '.scape-workspace.json', JSON.stringify({ owner: 'Soundscaper', sources: pins }));
	return { sources, root, revision: commit(root), pins };
}

test('assembles pinned source and keeps revision-bound Git reads and the raw checkout separate', context => {
	const { root, sources, revision } = fixture(context);
	const output = join(sources, 'output');
	const common = join(sources, 'common');
	write(common, 'src/common/contract.ts', 'new upstream bytes\n');
	commit(common);
	assembleWorkspace({ root, output, sources });
	assert.equal(git(output, 'rev-parse', 'HEAD'), revision);
	assert.equal(git(output, 'status', '--porcelain'), '');
	assert.match(git(output, 'show', `${revision}:src/common/contract.ts`), /owner = 'common'/u);
	assert.equal(readFileSync(join(output, '.github/workflows/quality.yml'), 'utf8'), 'name: Soundscaper\n');
	assert.ok(git(output, 'ls-files', 'src/framescaper/contract.ts'));
	assert.equal(existsSync(join(root, 'src/common')), false);
	assert.equal(git(root, 'status', '--porcelain'), '');
});

test('a later affected-check base is assembled from the whole source tree', context => {
	const { root, sources, revision } = fixture(context);
	const output = join(sources, 'output');
	const ownerSource = 'src/soundscaper/contract.ts';
	write(root, ownerSource, 'export const owner = 2;\n');
	commit(root);
	write(root, ownerSource, 'export const owner = 3;\n');
	commit(root);
	assembleWorkspace({ root, output, sources });
	const originalBaseRef = `refs/replace/${revision}`;
	assert.equal(git(output, 'for-each-ref', '--format=%(objectname)', originalBaseRef), '');

	assert.equal(materializeWorkspaceRevision(join(output, '.git'), revision), true);
	assert.deepEqual(git(output, 'diff', '--name-only', revision, 'HEAD').split('\n'), [ownerSource]);
	assert.equal(git(output, 'show', `${revision}:src/common/contract.ts`), "export const owner = 'common';");
	assert.equal(git(output, 'status', '--porcelain'), '');
});

test('fails on overlapping application inputs before changing an owner checkout', context => {
	const { root, sources, pins } = fixture(context);
	const frames = join(sources, 'Framescaper');
	write(frames, 'src/common/contract.ts', 'conflicting bytes\n');
	pins.Framescaper = commit(frames);
	write(root, '.scape-workspace.json', JSON.stringify({ owner: 'Soundscaper', sources: pins }));
	commit(root);
	assert.throws(() => assembleWorkspace({ root, output: join(sources, 'output'), sources }), /src\/common\/contract\.ts/u);
	assert.equal(git(root, 'status', '--porcelain'), '');
});

test('assembles in place for CI while preserving a complete corresponding-source archive', context => {
	const { root, sources, revision } = fixture(context);
	write(join(sources, 'common'), '.gitignore', '.scape/\n');
	const common = commit(join(sources, 'common'));
	const manifest = JSON.parse(readFileSync(join(root, '.scape-workspace.json'), 'utf8'));
	manifest.sources.common = common;
	write(root, '.scape-workspace.json', JSON.stringify(manifest));
	const head = commit(root);
	assembleWorkspace({ root, output: root, sources, ci: true, event: { before: revision } });
	assert.equal(git(root, 'rev-parse', 'HEAD'), head);
	assert.equal(git(root, 'status', '--porcelain'), '');
	assert.ok(git(root, 'ls-tree', '-r', revision, 'src/lightscaper'));
	const archive = execFileSync('git', ['-C', root, 'archive', '--format=tar', head]);
	assert.ok(archive.includes(Buffer.from('src/lightscaper/contract.ts')));
	assert.ok(archive.includes(Buffer.from("export const owner = 'common';")));
});

test('fetches each public pin from an independent shallow object database', context => {
	const { root, sources, revision } = fixture(context);
	const output = join(sources, 'fetched');
	const program = `import { assembleWorkspace } from ${JSON.stringify(new URL('../.github/actions/assemble-workspace/main.mjs', import.meta.url).href)};
		assembleWorkspace({ root: process.argv[1], output: process.argv[2] });`;
	const env = { ...process.env, GIT_CONFIG_COUNT: '2',
		GIT_CONFIG_KEY_0: `url.${pathToFileURL(`${sources}/`).href}.insteadOf`,
		GIT_CONFIG_VALUE_0: 'https://github.com/mindscaper-org/',
		GIT_CONFIG_KEY_1: 'protocol.file.allow', GIT_CONFIG_VALUE_1: 'always' };
	for (const name of ['common', 'Framescaper', 'Lightscaper', 'Motionscaper']) {
		git(sources, 'clone', '--quiet', '--bare', name, `${name}.git`);
	}
	execFileSync(process.execPath, ['--input-type=module', '-e', program, root, output], { env });
	for (const name of ['common', 'Framescaper', 'Lightscaper', 'Motionscaper']) {
		const pin = git(join(sources, name), 'rev-parse', 'HEAD');
		assert.equal(readFileSync(join(output, '.git/workspace-pins', name, pin, 'shallow'), 'utf8').trim(), pin);
	}
	assert.equal(git(output, 'rev-parse', 'HEAD'), revision);
	assert.equal(git(output, 'status', '--porcelain'), '');
});

test('retries transient public pin transport failures within a fixed budget', () => {
	const failures = [
		fixtureError('Git timed out', { code: 'ETIMEDOUT' }),
		Object.assign(new Error('Git returned an HTTP error'), { stderr: 'The requested URL returned error: 403' }),
	];
	let attempts = 0;
	const waits = [];
	retryPinnedFetch('common', () => {
		const failure = failures[attempts++];
		if (failure) throw failure;
	}, delay => { waits.push(delay); });
	assert.equal(attempts, 3);
	assert.deepEqual(waits, [1000, 3000]);

	const exhausted = Object.assign(new Error('Git failed'), { stderr: 'Recv failure: Operation timed out' });
	attempts = 0;
	assert.throws(() => retryPinnedFetch('Lightscaper', () => { attempts++; throw exhausted; }, () => {}), error => error === exhausted);
	assert.equal(attempts, 3);
});

test('reports an invalid public pin on the first attempt', () => {
	const missing = Object.assign(new Error('Git could not find the pin'), { stderr: 'remote error: upload-pack: not our ref' });
	let attempts = 0;
	assert.throws(() => retryPinnedFetch('common', () => { attempts++; throw missing; }, () => assert.fail('Invalid pins must fail immediately.')), error => error === missing);
	assert.equal(attempts, 1);
});
