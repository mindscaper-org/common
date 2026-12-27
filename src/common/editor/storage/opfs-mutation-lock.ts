/* SPDX-License-Identifier: AGPL-3.0-only */

export interface OpfsMutationLockPort {
	request(
		name: string,
		options: { readonly mode: 'exclusive'; readonly ifAvailable: true },
		consume: (lock: unknown) => Promise<void>,
	): Promise<void>;
}

export function opfsMutationConflict(): DOMException {
	return new DOMException('An OPFS mutation already owns the requested path.', 'NoModificationAllowedError');
}

export async function resolveOpfsMutationScope(
	directory: FileSystemDirectoryHandle,
	root: FileSystemDirectoryHandle,
): Promise<readonly string[]> {
	const scope = await root.resolve(directory);
	if (!scope) throw new DOMException('The OPFS mutation directory is outside this origin.', 'NoModificationAllowedError');
	return scope;
}

export async function acquireOpfsMutation(
	locks: OpfsMutationLockPort,
	scope: readonly string[],
	path: string,
): Promise<() => Promise<void>> {
	let admit!: (granted: boolean) => void;
	let release!: () => void;
	const admission = new Promise<boolean>(resolve => { admit = resolve; });
	const lifetime = new Promise<void>(resolve => { release = resolve; });
	const name = `scape:opfs-write:${JSON.stringify([...scope, path])}`;
	const settled = locks.request(name, { mode: 'exclusive', ifAvailable: true }, async lock => {
		admit(Boolean(lock));
		if (lock) await lifetime;
	});
	if (!await Promise.race([admission, settled.then(() => false)])) throw opfsMutationConflict();
	return () => { release(); return settled; };
}
