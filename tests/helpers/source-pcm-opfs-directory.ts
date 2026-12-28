/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';

export function createSourcePcmOpfsDirectory(files: Map<string, Blob>, { beforeCreate, beforeOpen, beforeRemove }: {
	readonly beforeCreate?: (path: string) => Promise<void>;
	readonly beforeOpen?: () => void;
	readonly beforeRemove?: (path: string) => void;
} = {}): FileSystemDirectoryHandle {
	const directory = {
		async getDirectoryHandle() { return directory; },
		async getFileHandle(path: string, options: Readonly<{ create?: boolean }> = {}) {
			if (!files.has(path) && !options.create) throw new DOMException('missing', 'NotFoundError');
			if (!files.has(path)) { await beforeCreate?.(path); files.set(path, new Blob()); }
			return {
				async createWritable() {
					beforeOpen?.();
					const parts: BlobPart[] = [];
					let position = 0;
					return {
						async write(part: FileSystemWriteChunkType) {
							if (typeof part === 'object' && 'position' in part && part.type === 'write') {
								assert.equal(part.position, 0);
								const payload = part.data as BlobPart;
								parts[0] = payload;
							} else { parts[position++] = part as BlobPart; }
						},
						async close() { files.set(path, new Blob(parts)); },
						async abort() { parts.length = 0; },
					};
				},
				async getFile() { return files.get(path) as Blob; },
			};
		},
		async removeEntry(path: string) {
			beforeRemove?.(path);
			if (!files.delete(path)) throw new DOMException('missing', 'NotFoundError');
		},
	};
	return directory as unknown as FileSystemDirectoryHandle;
}
