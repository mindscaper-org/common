/* SPDX-License-Identifier: AGPL-3.0-only */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addAlternate, git, gitDirectory, importCheckout, originalCommitExists, originalGit, projectionGit, retryPinnedFetch } from './git.mjs';

const REPOSITORIES = ['common', 'Framescaper', 'Lightscaper', 'Motionscaper', 'Soundscaper'];
const MANIFEST = '.scape-workspace.json';
const PIN = /^[a-f0-9]{40}$/u;
const OWNER_METADATA = new Set([MANIFEST, '.gitmodules', 'AGENTS.md', 'CODE_OF_CONDUCT.md', 'CONTRIBUTING.md', 'LICENSE', 'README.md', 'SECURITY.md']);

function readManifest(directory, revision) {
	let data;
	try {
		data = originalGit(directory, ['show', `${revision}:${MANIFEST}`]);
	} catch {
		return null;
	}
	const manifest = JSON.parse(data);
	const { owner, sources } = manifest;
	if (!REPOSITORIES.includes(owner) || !sources || Object.keys(sources).length !== REPOSITORIES.length - 1
		|| !REPOSITORIES.filter(name => name !== owner).every(name => Object.hasOwn(sources, name) && PIN.test(sources[name]))) {
		throw new Error(`Invalid workspace source pins in ${revision}.`);
	}
	return manifest;
}

function fetchPin(directory, name, revision, sources) {
	const local = sources && join(sources, name);
	if (local && existsSync(local)) addAlternate(directory, join(gitDirectory(local), 'objects'));
	if (originalCommitExists(directory, revision)) return;
	// Each owner may have a different shallow boundary. Keep fetch negotiation
	// in that owner's repository and share only its verified object database.
	const pinRepository = join(directory, 'workspace-pins', name, revision);
	mkdirSync(pinRepository, { recursive: true });
	git(pinRepository, ['init', '--bare', '--quiet']);
	retryPinnedFetch(name, () => originalGit(pinRepository, ['fetch', '--depth=1', '--no-tags', '--no-recurse-submodules',
		`https://github.com/mindscaper-org/${name}.git`, revision], { timeout: 120_000 }));
	addAlternate(directory, join(pinRepository, 'objects'));
	if (!originalCommitExists(directory, revision)) throw new Error(`${name} did not provide its pinned commit ${revision}.`);
}

function sourceInputs(directory, revision) {
	return originalGit(directory, ['ls-tree', '--full-tree', '-rz', revision]).split('\0').filter(Boolean).map(record => {
		const entry = /^(100644|100755|120000|160000) (blob|commit) ([a-f0-9]{40})\t([^\r\n]+)$/u.exec(record);
		if (!entry) throw new Error(`Invalid Git tree entry at ${revision}.`);
		const [, mode, kind, object, path] = entry;
		return { mode, kind, object, path };
	});
}

function ownerOverride(path) {
	return OWNER_METADATA.has(path) || path.startsWith('.github/') || path.startsWith('evidence/repository-split/')
		|| path.startsWith('tests/') || path.startsWith('config/');
}

function mergedIndex(directory, revision, manifest, sources) {
	const files = new Map();
	const add = (name, commit) => {
		for (const input of sourceInputs(directory, commit)) {
			if (input.kind === 'commit' || (name !== manifest.owner && OWNER_METADATA.has(input.path))
				|| (input.path === '.gitignore' && name !== 'common')) continue;
			const previous = files.get(input.path);
			if (!previous) files.set(input.path, { ...input, owner: name });
			else if (!ownerOverride(input.path)) {
				throw new Error(`Both ${previous.owner} and ${name} supply ${input.path}.`);
			}
		}
	};
	add(manifest.owner, revision);
	for (const name of REPOSITORIES.filter(name => name !== manifest.owner)) {
		const pin = manifest.sources[name];
		fetchPin(directory, name, pin, sources);
		add(name, pin);
	}
	return [...files.values()].map(({ mode, object, path }) => `${mode} ${object}\t${path}\0`).join('');
}

/** Bind a complete source tree to its owning checkout revision in the build-only Git directory. */
export function materializeWorkspaceRevision(directory, revision, sources) {
	if (!PIN.test(revision)) throw new Error(`Invalid owner revision ${revision}.`);
	if (!originalCommitExists(directory, revision)) return false;
	const existing = originalGit(directory, ['for-each-ref', '--format=%(objectname)', `refs/replace/${revision}`]).trim();
	if (existing) return true;
	const manifest = readManifest(directory, revision);
	if (!manifest) return false;
	const inputs = mergedIndex(directory, revision, manifest, sources);
	const env = { ...process.env, GIT_INDEX_FILE: join(directory, `workspace-index-${revision}`) };
	originalGit(directory, ['update-index', '-z', '--index-info'], { env, input: inputs });
	const tree = originalGit(directory, ['write-tree'], { env }).trim();
	const commit = originalGit(directory, ['cat-file', 'commit', revision]);
	const separator = commit.indexOf('\n\n');
	const headers = commit.slice(0, separator).replace(/^tree [^\n]+/u, `tree ${tree}`)
		.replace(/^gpgsig(?:-sha256)? [^\n]*(?:\n [^\n]*)*(?:\n|$)/gmu, '');
	const replacement = originalGit(directory, ['hash-object', '-t', 'commit', '-w', '--stdin'], {
		input: headers + commit.slice(separator),
	}).trim();
	originalGit(directory, ['replace', revision, replacement]);
	return true;
}

function comparisonRevisions(directory, revision, event) {
	const revisions = new Set([event?.before, event?.pull_request?.base?.sha].filter(value => PIN.test(value ?? '')));
	for (const reference of [`${revision}^`, 'refs/remotes/origin/main']) {
		try {
			revisions.add(originalGit(directory, ['rev-parse', '--verify', reference]).trim());
		} catch { /* A shallow checkout can lack comparison history. */ }
	}
	return revisions;
}

export function assembleWorkspace({ root, output, sources, ci = false, event }) {
	root = resolve(root);
	output = resolve(output);
	if (ci ? output !== root : output === root || existsSync(output)) throw new Error('Choose a new assembly output directory.');
	const original = join(root, '.git');
	const directory = ci ? join(root, '.scape/assembly.git') : join(output, '.git');
	mkdirSync(directory, { recursive: true });
	git(directory, ['init', '--bare', '--quiet']);
	const revision = importCheckout(root, directory);
	const sharedCheckout = join(root, '.scape/common');
	if (existsSync(join(sharedCheckout, '.git'))) addAlternate(directory, join(gitDirectory(sharedCheckout), 'objects'));
	if (!materializeWorkspaceRevision(directory, revision, sources)) throw new Error(`Missing ${MANIFEST} at ${revision}.`);
	for (const base of comparisonRevisions(directory, revision, event)) materializeWorkspaceRevision(directory, base, sources);
	projectionGit(directory, ['config', 'core.bare', 'false']);
	projectionGit(directory, ['config', 'core.worktree', output]);
	const origin = git(root, ['config', '--get', '--default', '', 'remote.origin.url']).trim();
	if (origin) projectionGit(directory, ['config', 'remote.origin.url', origin]);
	projectionGit(directory, ['update-ref', '--no-deref', 'HEAD', revision]);
	if (ci) {
		const archived = join(root, '.scape/checkout.git');
		const alternate = join(directory, 'objects/info/alternates');
		const originalObjects = join(gitDirectory(root), 'objects').replaceAll('\\', '/');
		const retiredObjects = join(archived, 'objects').replaceAll('\\', '/');
		renameSync(original, archived);
		writeFileSync(alternate, readFileSync(alternate, 'utf8').replace(`${originalObjects}\n`, `${retiredObjects}\n`));
		writeFileSync(original, `gitdir: ${relative(root, directory).replaceAll('\\', '/')}\n`);
	}
	git(output, ['reset', '--hard', '--quiet', revision]);
	writeFileSync(join(directory, 'scape-workspace'), '1\n');
	return { output, revision };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const ci = process.env.GITHUB_ACTIONS === 'true' && process.argv.includes('--ci');
	const root = ci ? process.env.GITHUB_WORKSPACE : process.cwd();
	const event = ci && process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : undefined;
	const output = ci ? root : process.argv[2] ?? join(root, '.scape/workspace');
	const sources = ci ? undefined : process.argv[3] ?? dirname(root);
	const workspace = assembleWorkspace({ root, output, sources, ci, event });
	if (ci && process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, 'SCAPE_ASSEMBLED_WORKSPACE=1\n');
	process.stdout.write(`Assembled ${workspace.revision} in ${workspace.output}\n`);
}
