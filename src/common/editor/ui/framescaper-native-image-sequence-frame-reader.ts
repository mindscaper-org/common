/* SPDX-License-Identifier: AGPL-3.0-only */

import type {
	FramescaperNativeImageSequenceBridge,
	FramescaperNativeImageSequenceDecodeClaim,
} from './framescaper-native-image-sequence-bridge.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';
import { dataViewOf } from '../../foundation/data-view.ts';

type NativeDecodeReadPort = Required<Pick<FramescaperNativeImageSequenceBridge, 'readImageSequenceDecode'>>;

const HEADER_BYTES = 59;
const FRAME_HEADER_BYTES = 32;
const MAXIMUM_READ_BYTES = 16 * 1024 * 1024;

export function nativeImageSequenceDecodeByteLength(frameCount: number, width: number, height: number): number {
	return safeAdd(HEADER_BYTES, safeProduct(frameCount, safeAdd(FRAME_HEADER_BYTES, safeProduct(width, height, 4))));
}

export async function readFramescaperNativeImageSequenceFrame(
	claim: FramescaperNativeImageSequenceDecodeClaim,
	ordinal: number,
	bridge: NativeDecodeReadPort,
	signal: AbortSignal,
): Promise<Uint8ClampedArray<ArrayBuffer>> {
	const frameBytes = safeProduct(claim.width, claim.height, 4);
	const headerOffset = safeAdd(HEADER_BYTES,
		safeProduct(ordinal, safeAdd(FRAME_HEADER_BYTES, frameBytes)));
	const header = await readExactRange(bridge, claim.claimId, headerOffset, FRAME_HEADER_BYTES, signal);
	const frame = dataViewOf(header);
	if (safeBigInt(frame.getBigUint64(0, true), 'frame ordinal') !== ordinal
		|| safeSignedBigInt(frame.getBigInt64(8, true), 'frame timestamp') !== ordinal
		|| safeSignedBigInt(frame.getBigInt64(16, true), 'frame duration') !== 1
		|| safeBigInt(frame.getBigUint64(24, true), 'frame byte length') !== frameBytes) {
		throw new Error('The native image-sequence frame header changed exact ordinal, time, or extent.');
	}
	const frameOffset = safeAdd(headerOffset, FRAME_HEADER_BYTES);
	const output = new Uint8ClampedArray(frameBytes);
	for (let copied = 0; copied < frameBytes;) {
		throwIfNativeImageSequenceAborted(signal);
		const length = Math.min(MAXIMUM_READ_BYTES, frameBytes - copied);
		const value = await readExactRange(bridge, claim.claimId, safeAdd(frameOffset, copied), length, signal);
		output.set(value, copied);
		copied += length;
	}
	return output;
}

async function readExactRange(
	bridge: NativeDecodeReadPort,
	claimId: string, offset: number, length: number, signal: AbortSignal,
): Promise<Uint8Array> {
	throwIfNativeImageSequenceAborted(signal);
	const value = await bridge.readImageSequenceDecode({ claimId, offset, length });
	if (!(value instanceof Uint8Array) || value.byteLength !== length) {
		throw new Error('The native image-sequence frame range was short or not binary.');
	}
	throwIfNativeImageSequenceAborted(signal);
	return value;
}

export function throwIfNativeImageSequenceAborted(signal: AbortSignal): void {
	if (signal.aborted) throw signal.reason ?? new DOMException('Operation was cancelled.', 'AbortError');
}

function safeAdd(left: number, right: number): number {
	if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) || left < 0 || right < 0
		|| left > Number.MAX_SAFE_INTEGER - right) throw new RangeError('Native image-sequence byte accounting overflowed.');
	return left + right;
}
function safeProduct(...values: number[]): number {
	return values.reduce((total, value) => {
		if (!isSafeIntegerInRange(value, 0) || (value && total > Number.MAX_SAFE_INTEGER / value)) {
			throw new RangeError('Native image-sequence byte accounting overflowed.');
		}
		return total * value;
	}, 1);
}
function safeBigInt(value: bigint, label: string): number {
	if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`Native image-sequence ${label} is too large.`);
	return Number(value);
}
function safeSignedBigInt(value: bigint, label: string): number {
	if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw new RangeError(`Native image-sequence ${label} is too large.`);
	}
	return Number(value);
}
