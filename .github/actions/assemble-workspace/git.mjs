/* SPDX-License-Identifier: AGPL-3.0-only */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_OUTPUT = 64 * 1024 * 1024;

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
