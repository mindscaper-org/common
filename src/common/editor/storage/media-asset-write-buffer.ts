/* SPDX-License-Identifier: AGPL-3.0-only */

import { MEDIA_ASSET_STREAM_CHUNK_BYTES } from './media-asset-chunk-schema.ts';

interface MediaAssetWriteSnapshot {
	readonly prefix: Uint8Array;
	readonly remainder?: Uint8Array;
}

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const bufferOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const offsetOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset')!.get!;
const lengthOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;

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

	/** Admit the genuine input view and own its exact bytes before waiting on storage. */
	snapshot(input: Uint8Array, remainingBytes: number): MediaAssetWriteSnapshot {
		if (!(input instanceof Uint8Array)) throw new TypeError('Media chunks must be Uint8Array values.');
		const length = Reflect.apply(lengthOf, input, []) as number;
		if (length > MEDIA_ASSET_STREAM_CHUNK_BYTES) {
			throw new RangeError('A streamed emission exceeds the fixed 4 MiB media chunk limit.');
		}
		if (length > remainingBytes) throw new RangeError('Streamed media bytes exceed the declared asset size.');
		if (!length) return { prefix: new Uint8Array() };
		const bytes = this.#bytes ??= new Uint8Array(this.#capacity);
		const available = bytes.byteLength - this.#length;
		const prefix = bytes.subarray(this.#length, this.#length + Math.min(length, available));
		if (length <= available) {
			prefix.set(input);
			return { prefix };
		}
		const view = new Uint8Array(
			Reflect.apply(bufferOf, input, []) as ArrayBufferLike,
			Reflect.apply(offsetOf, input, []) as number,
			length,
		);
		prefix.set(view.subarray(0, available));
		return { prefix, remainder: view.slice(available) };
	}

	append({ prefix, remainder }: MediaAssetWriteSnapshot, signal?: AbortSignal): Promise<void> | undefined {
		const bytes = this.#bytes;
		if (!bytes || !prefix.byteLength) return;
		this.#length += prefix.byteLength;
		if (remainder) return this.#continueWithRemainder(bytes, remainder, signal);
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

	async #continueWithRemainder(bytes: Uint8Array, remainder: Uint8Array, signal?: AbortSignal): Promise<void> {
		await this.flush(signal);
		// Each admitted emission is at most one chunk, so its remainder fits.
		bytes.set(remainder);
		this.#length = remainder.byteLength;
	}
}
