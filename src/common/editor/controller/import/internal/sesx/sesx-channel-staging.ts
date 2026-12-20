/* SPDX-License-Identifier: AGPL-3.0-only */

import type { SesxChannelSelection } from '../../../../sesx-channel-map.ts';
import type { SesxDecodedMediaInfo } from '../../../../sesx-import-project.ts';
import type { NativeProjectStore, NativeSourceWriter } from '../../../document/native-project-types.ts';

interface ChannelVariant {
	readonly id: string;
	readonly selection: SesxChannelSelection;
}

interface SesxChannelStageRequest {
	readonly store: Pick<NativeProjectStore, 'beginSourceWrite'>;
	readonly variants: readonly ChannelVariant[];
	readonly name: string;
	readonly mimeType: string;
	readonly input: SesxDecodedMediaInfo;
	readonly chunkFrames: number;
	readonly signal: AbortSignal;
	readonly assertCurrent: () => void;
	readonly persistedSourceIds: string[];
	readonly compressed: boolean;
	readonly decode: (receive: (channels: readonly Float32Array[]) => Promise<void>) => Promise<void>;
}

/** Each authorized decoded packet is written to its selected layouts before advancing the decoder. */
export async function stageSesxChannelSources(request: SesxChannelStageRequest): Promise<boolean> {
	const { store, input, signal, assertCurrent } = request;
	const writers: Array<Readonly<{ variant: ChannelVariant; writer: NativeSourceWriter }>> = [];
	let storageFailure = false;
	let frames = 0;
	try {
		for (const variant of request.variants) {
			assertCurrent();
			storageFailure = true;
			const writer = await store.beginSourceWrite(variant.id, {
				name: request.name, mimeType: request.mimeType, sampleRate: input.sampleRate,
				channelCount: variant.selection.length, chunkFrames: request.chunkFrames,
			});
			writers.push({ variant, writer });
			storageFailure = false;
		}
		await request.decode(async channels => {
			assertCurrent();
			const count = channels[0]?.length ?? 0;
			if (channels.length !== input.channelCount || count < 1 || count > request.chunkFrames
				|| channels.some(channel => channel.length !== count) || frames + count > input.frameCount) {
				throw new Error('A decoded SESX audio packet does not match its source.');
			}
			for (const { variant, writer } of writers) {
				assertCurrent();
				storageFailure = true;
				await writer.write(variant.selection.map(index => channels[index]!));
				storageFailure = false;
			}
			frames += count;
		});
		if (frames !== input.frameCount) throw new Error('Decoded SESX audio ended early.');
		for (const { variant, writer } of writers) {
			assertCurrent();
			storageFailure = true;
			await writer.commit({ sampleRate: input.sampleRate, channelCount: variant.selection.length });
			request.persistedSourceIds.push(variant.id);
			storageFailure = false;
		}
		assertCurrent();
		return true;
	} catch (error) {
		for (const { writer } of writers) await Promise.resolve().then(() => writer.abort()).catch(() => undefined);
		if (!request.compressed || storageFailure || signal.aborted || error instanceof RangeError
			|| (error instanceof Error && error.name === 'AbortError')) throw error;
		assertCurrent();
		return false;
	}
}
