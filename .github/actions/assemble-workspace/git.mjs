/* SPDX-License-Identifier: AGPL-3.0-only */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_OUTPUT = 64 * 1024 * 1024;
const PIN_FETCH_RETRY_DELAYS = [1000, 3000];
const TRANSIENT_FETCH_FAILURE = /(?:the requested URL returned error: (?:403|429|5\d{2})\b|operation timed out|connection (?:reset|timed out)|could not (?:resolve host|connect to server)|remote end hung up unexpectedly|HTTP\/2 stream .* was not closed cleanly)/iu;

/** Retry the same public fetch after transport failures while preserving Git's final error. */
export function retryPinnedFetch(name, fetch, wait = waitBeforeRetry) {
	for (let attempt = 0; ; attempt++) {
		try { fetch(); return; }
		catch (error) {
			const delay = PIN_FETCH_RETRY_DELAYS[attempt];
			if (delay === undefined || (error.code !== 'ETIMEDOUT' && !TRANSIENT_FETCH_FAILURE.test(error.stderr ?? ''))) throw error;
			process.stderr.write(`Git transport failed while fetching ${name}. Retrying the pinned fetch.\n`);
			wait(delay);
		}
	}
}

function waitBeforeRetry(milliseconds) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

export function git(root, args, options = {}) {
	return execFileSync('git', ['-C', root, ...args], {
		encoding: 'utf8', maxBuffer: MAX_OUTPUT, stdio: ['pipe', 'pipe', 'pipe'], ...options,
	});
}

export function gitDirectory(root) {
	return git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
}

export function projectionGit(directory, args, options) {
	return git(directory, ['--git-dir', directory, ...args], options);
}

export function addAlternate(directory, gitObjects) {
	const path = join(directory, 'objects/info/alternates');
	const entries = existsSync(path) ? readFileSync(path, 'utf8').trimEnd().split('\n') : [];
	const normalized = gitObjects.replaceAll('\\', '/');
	if (!entries.includes(normalized)) writeFileSync(path, [...entries, normalized].join('\n') + '\n');
}

export function originalGit(directory, args, options = {}) {
	return projectionGit(directory, ['--no-replace-objects', ...args], options);
}

export function originalCommitExists(directory, revision) {
	try {
		originalGit(directory, ['cat-file', '-e', `${revision}^{commit}`]);
		return true;
	} catch {
		return false;
	}
}

export function importCheckout(root, directory) {
	const source = gitDirectory(root);
	addAlternate(directory, join(source, 'objects'));
	if (existsSync(join(source, 'shallow'))) writeFileSync(join(directory, 'shallow'), readFileSync(join(source, 'shallow')));
	const refs = git(root, ['for-each-ref', '--format=update %(refname) %(objectname)', 'refs/heads', 'refs/remotes', 'refs/tags']);
	if (refs.trim()) projectionGit(directory, ['update-ref', '--stdin'], { input: refs });
	return git(root, ['rev-parse', 'HEAD']).trim();
}
