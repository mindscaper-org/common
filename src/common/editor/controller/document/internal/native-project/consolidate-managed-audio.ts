/* SPDX-License-Identifier: AGPL-3.0-only */

import type { AudioEditorCommand } from '../../../../commands/protocol.ts';
import { createStableId } from '../../../../stable-id.js';
import { sameStoredSourceIdentity, type StorageRecord } from '../../../../storage/media-records.ts';
import { RequiredWavPackEncodingError } from '../../../../storage/pcm-repository.ts';
import type { SourcePcmReadSession, SourceReadOptions } from '../../../../storage/source-read-repository.ts';
import type { ConsolidateAudioCacheStore } from './consolidate-linked-audio-cache.ts';
import { cleanupConsolidation, withConsolidationCleanup, type ConsolidationFailure } from './consolidation-cleanup.ts';
import { addDeliveryReportItem, createDeliveryReport, sealDeliveryReport, type DeliveryReport } from '../../../../delivery-report.ts';
import { isNonArrayObject } from '../../../../../foundation/non-array-object.ts';
import { isSafeIntegerInRange } from '../../../../../foundation/safe-integer-range.ts';
import { thrownValueMessage } from '../../../../../foundation/thrown-value-message.ts';

export interface ConsolidateManagedAudioStore extends ConsolidateAudioCacheStore {
	getSourceMetadata?(id: string): Promise<unknown>;
	openSourceReadSession?(id: string, options?: SourceReadOptions): Promise<SourcePcmReadSession | null>;
	discardSourceIfCurrent?(source: StorageRecord): Promise<boolean>;
}

interface RetainedPcm {
	readonly sourceId: string;
	readonly reason: string;
}

export function reportConsolidatedPcm(
	report: DeliveryReport, sourceIds: readonly string[], options: Readonly<{ retained?: readonly RetainedPcm[]; failure?: unknown }> = {},
): DeliveryReport {
	const draft = createDeliveryReport(report.subject);
	for (const item of report.items) addDeliveryReportItem(draft, item);
	for (const id of sourceIds) addDeliveryReportItem(draft, {
		code: 'consolidate.pcm-wavpack', disposition: 'converted', scope: { kind: 'source', id },
		message: 'The audio source was converted to verified lossless WavPack; its raw generation remains available to undo.',
	});
	for (const { sourceId, reason } of options.retained ?? []) addDeliveryReportItem(draft, {
		code: 'consolidate.pcm-retained', disposition: 'preserved', severity: 'info', scope: { kind: 'source', id: sourceId },
		data: { reason }, message: 'The original PCM was retained after WavPack encoding failed.',
	});
	const { failure } = options;
	if (failure !== undefined) addDeliveryReportItem(draft, {
		code: 'consolidate.pcm-conversion-failed', disposition: 'missing', severity: 'error',
		data: { reason: thrownValueMessage(failure) },
		message: 'PCM consolidation could not finish. The project still references its original audio.',
	});
	return sealDeliveryReport(draft);
}

/** New immutable physical sources keep old project and undo generations readable. */
export async function prepareManagedAudioConsolidation(
	project: Readonly<Record<string, unknown>>, store: ConsolidateManagedAudioStore,
	assertCurrent: () => void, signal?: AbortSignal,
): Promise<{ readonly commands: AudioEditorCommand[]; readonly retained: readonly RetainedPcm[]; discard(): Promise<void> }> {
	const published: StorageRecord[] = [];
	const discard = async (): Promise<void> => {
		const failures = await Promise.allSettled(published.map((source) => store.discardSourceIfCurrent?.(source)));
		const errors = failures.filter((entry): entry is PromiseRejectedResult => entry.status === 'rejected')
			.map((entry) => entry.reason as unknown);
		if (errors.length) throw new AggregateError(errors, 'Consolidated audio cleanup failed.', { cause: errors[0] });
	};
	const commands: AudioEditorCommand[] = [];
	const retained: RetainedPcm[] = [];
	if (!store.beginSourceWrite || !store.openSourceReadSession || !store.getSourceMetadata) return { commands, retained, discard };
	const clipsBySource = new Map<unknown, { clipId: string; sourceStartFrame: number }[]>();
	for (const clip of [...records(project.clips), ...records(record(project.projectBin)?.clips)]) {
		const sourceId = clip.sourceId;
		const binding = { clipId: String(clip.id), sourceStartFrame: Number(clip.sourceStartFrame) };
		const clips = clipsBySource.get(sourceId);
		if (clips) clips.push(binding);
		else clipsBySource.set(sourceId, [binding]);
	}
	try {
		for (const source of records(project.sources)) {
			ready(assertCurrent, signal);
			if (source.kind === 'video') continue;
			const key = String(source.storageKey || source.id);
			const metadata = storedSource(await store.getSourceMetadata(key));
			ready(assertCurrent, signal);
			if (!metadata || (metadata.storage !== 'copy-on-write' && metadata.rawChunkCount === 0)) continue;
			const chunkCount = positiveInteger(metadata.chunkCount), frameCount = positiveInteger(metadata.frameCount ?? metadata.frameLength);
			const channelCount = Number(source.channelCount);
			if (frameCount !== Number(source.frameCount) || Number(metadata.channelCount) !== channelCount
				|| Number(metadata.sampleRate) !== Number(source.sampleRate)) throw new Error('Consolidation source geometry changed.');
			const input = await store.openSourceReadSession(key, { expectedSource: metadata, signal });
			if (!input) throw new Error('Consolidation requires the exact stored audio generation.');
			let failure: ConsolidationFailure | undefined;
			let encodingRefusal: RequiredWavPackEncodingError | undefined;
			try {
				const replacementId = createStableId('consolidated-audio');
				const writer = await store.beginSourceWrite(replacementId, {
					sampleRate: source.sampleRate, channelCount: source.channelCount,
					...(metadata.chunkFrames != null && { chunkFrames: metadata.chunkFrames }),
					pcmEncodingPolicy: 'wavpack-required', requirePersistentPcm: true,
				});
				let copiedFrames = 0;
				try {
					for (let index = 0; index < chunkCount; index += 1) {
						const chunk = await input.chunk(index, { signal });
						ready(assertCurrent, signal);
						if (chunk.channels.length !== channelCount || chunk.channels.some(channel => channel.length !== chunk.frames)) {
							throw new Error('Consolidation source geometry changed.');
						}
						copiedFrames += chunk.frames;
						if (copiedFrames > frameCount) throw new Error('Consolidation audio exceeds its source frame count.');
						// Check the remaining original packets before reusing a source whose encoding failed.
						if (encodingRefusal) continue;
						try { await writer.write(chunk.channels, { signal }); }
						catch (error) {
							if (!(error instanceof RequiredWavPackEncodingError)) throw error;
							encodingRefusal = error;
						}
						ready(assertCurrent, signal);
					}
					if (copiedFrames !== frameCount) throw new Error('Consolidation audio is missing source frames.');
					if (!encodingRefusal) {
						const replacement = storedSource(await writer.commit({}, { signal }));
						if (!replacement) throw new Error('Consolidation did not publish source metadata.');
						published.push(replacement);
						ready(assertCurrent, signal);
						if (replacement.rawChunkCount !== 0 || replacement.wavpackChunkCount !== chunkCount
							|| Number(replacement.frameCount) !== frameCount) throw new Error('Consolidation requires WavPack for every PCM packet.');
						await verifyCopy(store, input, replacement, chunkCount, assertCurrent, signal);
					}
				} catch (error) { await cleanupConsolidation(() => writer.abort(), { error }); throw error; }
				if (encodingRefusal) await cleanupConsolidation(() => writer.abort(), { error: encodingRefusal });
				if (!sameStoredSourceIdentity(storedSource(await store.getSourceMetadata(key)), metadata)) {
					throw new Error('Consolidation source generation changed before binding.');
				}
				ready(assertCurrent, signal);
				if (encodingRefusal) retained.push({ sourceId: String(source.id), reason: encodingRefusal.message });
				else {
					const clips = clipsBySource.get(source.id) ?? [];
					commands.push({ type: 'source/rewrite-media', sourceId: String(source.id),
						changes: { storageKey: replacementId }, clips });
				}
			} catch (error) { failure = { error }; throw error; }
			finally { await cleanupConsolidation(() => input.release(), failure ?? (encodingRefusal ? { error: encodingRefusal } : undefined)); }
		}
		return { commands, retained, discard };
	} catch (error) {
		await cleanupConsolidation(discard, { error });
		throw error;
	}
}

async function verifyCopy(
	store: ConsolidateManagedAudioStore, original: SourcePcmReadSession, replacement: StorageRecord,
	chunkCount: number, assertCurrent: () => void, signal?: AbortSignal,
): Promise<void> {
	const copy = await store.openSourceReadSession?.(String(replacement.id), { expectedSource: replacement, signal });
	if (!copy) throw new Error('Consolidation requires a fresh read of its published PCM.');
	await withConsolidationCleanup(async () => {
		for (let index = 0; index < chunkCount; index += 1) {
			const expected = await original.chunk(index, { signal });
			const actual = await copy.chunk(index, { signal });
			ready(assertCurrent, signal);
			if (expected.frames !== actual.frames || expected.channels.length !== actual.channels.length) {
				throw new Error('Consolidated PCM geometry differs from its source.');
			}
			for (let channel = 0; channel < expected.channels.length; channel += 1) {
				const left = expected.channels[channel], right = actual.channels[channel];
				const leftBits = new Uint32Array(left.buffer, left.byteOffset, left.length);
				const rightBits = new Uint32Array(right.buffer, right.byteOffset, right.length);
				if (leftBits.length !== rightBits.length || leftBits.some((bits, frame) => bits !== rightBits[frame])) {
					throw new Error('Consolidated PCM did not preserve its exact source sample bits.');
				}
			}
		}
	}, () => copy.release());
}

function record(value: unknown): Record<string, unknown> | null {
	return isNonArrayObject(value) ? value as Record<string, unknown> : null;
}
function records(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value) ? value.flatMap((entry) => { const result = record(entry); return result ? [result] : []; }) : [];
}
function storedSource(value: unknown): StorageRecord | null {
	const item = record(value);
	if (!item) return null;
	if (typeof item.id !== 'string' || typeof item.storage !== 'string'
		|| (item.sourceToken != null && typeof item.sourceToken !== 'string')
		|| (item.path != null && typeof item.path !== 'string')
		|| (item.baseSourceId != null && typeof item.baseSourceId !== 'string')
		|| (item.pcmEncodingVersion != null && typeof item.pcmEncodingVersion !== 'number')) {
		throw new Error('Consolidation source metadata has invalid generation fields.');
	}
	return { ...item, id: item.id, storage: item.storage, sourceToken: item.sourceToken ?? null,
		path: item.path ?? null, baseSourceId: item.baseSourceId ?? null, pcmEncodingVersion: item.pcmEncodingVersion ?? null };
}
function positiveInteger(value: unknown): number {
	if (!isSafeIntegerInRange(value, 1)) throw new RangeError('Consolidation requires positive source geometry.');
	return Number(value);
}
function ready(assertCurrent: () => void, signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason ?? new DOMException('Consolidation was cancelled.', 'AbortError');
	assertCurrent();
}
