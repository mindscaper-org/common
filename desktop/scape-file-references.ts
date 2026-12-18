/* SPDX-License-Identifier: AGPL-3.0-only */
import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute } from 'node:path';
import { exactOriginalFileIdentity, type ExactOriginalFileIdentity } from './original-file-identity.ts';

interface Reference {
	readonly id: string;
	readonly path: string;
}

interface Registry {
	readonly files: readonly Reference[];
	readonly recent: readonly string[];
}

export interface ResolvedScapeFile {
	readonly path: string;
	readonly version: string;
	readonly identity: ExactOriginalFileIdentity;
}

type FileIdentity = ExactOriginalFileIdentity | Readonly<Record<string, string>>;

function versionFor(details: FileIdentity): string {
	return [details.dev, details.ino, details.size, details.mtimeNs, details.ctimeNs].join('.');
}

const MAX_RECENT = 20;
const MAX_REFERENCES = 16384;
const isScapePath = (path: string) => isAbsolute(path) && /\.(?:sscape|fscape|liscape|scape)$/iu.test(path);
const isMissing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** Main-owned file locations persist separately from temporary project documents. */
export class ScapeFileReferences {
	#state: Promise<Registry> | null = null;
	#tail: Promise<unknown> = Promise.resolve();
	#pendingRecent = new Set<string>();
	#legacySeed: Registry | null = null;

	constructor(readonly filePath: string) {
	}

	async remember(path: string, recent: boolean, expected?: ExactOriginalFileIdentity): Promise<string> {
		const canonical = await this.#canonicalPath(path, expected);
		return await this.#update(state => {
			const [next, id] = rememberPath(state, canonical, recent);
			if (id === null) throw new RangeError('Scape file reference limit reached.');
			return [next, id];
		});
	}

	/** An already opened or saved file can wait for the recent-file registry. */
	rememberRecent(path: string, expected: FileIdentity): Promise<string | null> {
		return this.#enqueue(async () => {
			const canonical = await this.#canonicalPath(path, expected).catch(() => null);
			if (canonical === null) return null;
			this.#pendingRecent.delete(canonical);
			this.#pendingRecent.add(canonical);
			if (this.#pendingRecent.size > MAX_RECENT) this.#pendingRecent.delete(this.#pendingRecent.values().next().value!);
			const state = await this.#savePendingRecent().catch(() => null);
			return state?.files.find(file => file.path === canonical)?.id ?? null;
		});
	}

	async #canonicalPath(path: string, expected?: FileIdentity): Promise<string> {
		if (!isScapePath(path) || path.includes('\0')) throw new TypeError('A Scape file selection is required.');
		const canonical = await realpath(path);
		if (expected && (await this.#readFile(canonical))?.version !== versionFor(expected)) {
			throw new DOMException('The selected Scape file changed before it was remembered.', 'AbortError');
		}
		if (!isScapePath(canonical)) throw new TypeError('A Scape file selection is required.');
		return canonical;
	}

	async seedRecent(paths: readonly string[]): Promise<void> {
		const files = [...new Set(paths)].filter(isScapePath).slice(0, MAX_RECENT)
			.map(path => ({ id: randomBytes(24).toString('hex'), path }));
		if (!files.length) return;
		await this.#enqueue(async () => {
			this.#legacySeed ??= { files, recent: files.map(file => file.id) };
			await this.#migrateRecent();
		});
	}

	async #migrateRecent(): Promise<void> {
		const seed = this.#legacySeed;
		if (seed === null) return;
		try {
			const existing = await lstat(this.filePath).catch(error => {
				if (isMissing(error)) return null;
				throw error;
			});
			if (existing) {
				this.#legacySeed = null;
				this.#state = null;
				return;
			}
			// Keep stable, usable references for this process while migration is pending.
			this.#state = Promise.resolve(seed);
			await this.#persist(seed);
		} catch {
			// The profile can be opened even when the optional migration cannot write.
		}
	}

	recent(): Promise<readonly { id: string; title: string }[]> {
		return this.#enqueue(async () => {
			if (this.#pendingRecent.size) await this.#savePendingRecent().catch(() => undefined);
			const state = await this.#loadState();
			const files = new Map(state.files.map(file => [file.id, file]));
			return state.recent.flatMap(id => {
				const file = files.get(id);
				return file ? [{ id, title: fileDisplayName(file.path) }] : [];
			});
		});
	}

	async clearRecent(): Promise<void> {
		await this.#enqueue(async () => {
			await this.#persist({ ...await this.#loadState(), recent: [] });
			this.#pendingRecent.clear();
		});
	}

	async resolve(id: string): Promise<ResolvedScapeFile | null> {
		const reference = (await this.#current()).files.find(file => file.id === id);
		return reference ? await this.#readFile(reference.path) : null;
	}

	async #readFile(path: string): Promise<ResolvedScapeFile | null> {
		try {
			const details = await lstat(path, { bigint: true });
			if (!details.isFile() || await realpath(path) !== path) return null;
			const identity = exactOriginalFileIdentity(details);
			return { path, identity, version: versionFor(identity) };
		} catch (error) {
			if (isMissing(error)) return null;
			throw new Error('Could not access the saved Scape file.', { cause: error });
		}
	}

	#current(): Promise<Registry> {
		return this.#enqueue(() => this.#loadState());
	}

	#update<Result>(transform: (state: Registry) => readonly [Registry, Result]): Promise<Result> {
		return this.#enqueue(() => this.#writeUpdate(transform));
	}

	#enqueue<Result>(run: () => Promise<Result>): Promise<Result> {
		const task = this.#tail.catch(() => undefined).then(run);
		this.#tail = task;
		return task;
	}

	async #savePendingRecent(): Promise<Registry> {
		const result = await this.#writeUpdate(current => {
			let next = current;
			for (const path of this.#pendingRecent) [next] = rememberPath(next, path, true);
			return [next, next];
		});
		this.#pendingRecent.clear();
		return result;
	}

	async #writeUpdate<Result>(transform: (state: Registry) => readonly [Registry, Result]): Promise<Result> {
		const current = await this.#loadState();
		const [next, result] = transform(current);
		if (next.files !== current.files || !equalList(next.recent, current.recent)) await this.#persist(next);
		return result;
	}

	async #persist(next: Registry): Promise<void> {
		await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
		const temporary = `${this.filePath}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
			await rename(temporary, this.filePath);
		} finally {
			await rm(temporary, { force: true }).catch(() => undefined);
		}
		this.#state = Promise.resolve(next);
		this.#legacySeed = null;
	}

	async #loadState(): Promise<Registry> {
		await this.#migrateRecent();
		return await (this.#state ??= this.#load().catch(error => {
			this.#state = null;
			throw error;
		}));
	}

	async #load(): Promise<Registry> {
		try {
			const value = JSON.parse(await readFile(this.filePath, 'utf8')) as Partial<Registry>;
			if (!Array.isArray(value?.files) || !Array.isArray(value.recent)) return { files: [], recent: [] };
			const files = value.files.slice(0, MAX_REFERENCES).filter(row => row && typeof row.id === 'string'
				&& /^[a-f0-9]{48}$/u.test(row.id) && typeof row.path === 'string' && !row.path.includes('\0') && isScapePath(row.path));
			const ids = new Set(files.map(file => file.id));
			return { files, recent: [...new Set(value.recent.filter(id => ids.has(id)))].slice(0, MAX_RECENT) };
		} catch (error) {
			if (isMissing(error) || error instanceof SyntaxError) return { files: [], recent: [] };
			throw error;
		}
	}
}

function rememberPath(state: Registry, path: string, recent: boolean): readonly [Registry, string | null] {
	const existing = state.files.find(file => file.path === path);
	if (!existing && state.files.length >= MAX_REFERENCES) return [state, null];
	const id = existing?.id ?? randomBytes(24).toString('hex');
	return [{ files: existing ? state.files : [...state.files, { id, path }],
		recent: recent ? [id, ...state.recent.filter(value => value !== id)].slice(0, MAX_RECENT) : state.recent }, id];
}

function equalList(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function fileDisplayName(path: string): string {
	return Array.from(basename(path), character => {
		const code = character.charCodeAt(0);
		return code < 32 || code === 127 ? '_' : character;
	}).join('').slice(0, 255);
}
