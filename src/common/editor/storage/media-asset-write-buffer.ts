/* SPDX-License-Identifier: AGPL-3.0-only */

/** Up to one fixed-size staging buffer, reused only after the sink acknowledges its view. */
export class MediaAssetWriteBuffer {
	readonly #capacity: number;
	readonly #write: (chunk: Uint8Array, signal?: AbortSignal) => Promise<void>;
	#bytes: Uint8Array | undefined;
	#length = 0;

	constructor(capacity: number, write: (chunk: Uint8Array, signal?: AbortSignal) => Promise<void>) {
		this.#capacity = capacity;
		this.#write = write;
	}

	/** Copy each caller's admitted emission before the writer waits on storage. */
	snapshot(input: Uint8Array): Uint8Array {
		const length = input.byteLength;
		if (!length) return new Uint8Array();
		const bytes = this.#bytes ??= new Uint8Array(this.#capacity);
		const end = this.#length + length;
		const snapshot = end <= bytes.byteLength ? bytes.subarray(this.#length, end) : new Uint8Array(length);
		snapshot.set(input);
		return snapshot;
	}

	append(snapshot: Uint8Array, signal?: AbortSignal): Promise<void> | undefined {
		const bytes = this.#bytes;
		if (!bytes || !snapshot.byteLength) return;
		if (bytes.buffer !== snapshot.buffer) return this.#appendAcrossBoundary(bytes, snapshot, signal);
		this.#length += snapshot.byteLength;
		if (this.#length === bytes.byteLength) return this.flush(signal);
	}

	async flush(signal?: AbortSignal): Promise<void> {
		const bytes = this.#bytes;
		const length = this.#length;
		if (!bytes || !length) return;
		await this.#write(length === bytes.byteLength ? bytes : bytes.subarray(0, length), signal);
		this.#length = 0;
	}

	release(): void {
		this.#bytes = undefined;
		this.#length = 0;
	}

	async #appendAcrossBoundary(bytes: Uint8Array, snapshot: Uint8Array, signal?: AbortSignal): Promise<void> {
		const available = bytes.byteLength - this.#length;
		bytes.set(snapshot.subarray(0, available), this.#length);
		this.#length = bytes.byteLength;
		await this.flush(signal);
		// Each admitted emission is at most one chunk, so its remaining bytes fit.
		const tail = snapshot.subarray(available);
		bytes.set(tail);
		this.#length = tail.byteLength;
	}
}
