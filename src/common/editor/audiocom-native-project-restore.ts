/* SPDX-License-Identifier: AGPL-3.0-only */

import { AUDIOCOM_CLOUD_METADATA_BYTES } from './audiocom-resource-ids.ts';
import { decodeAudacityBinaryXml } from './audacity-binary-xml.js';
import { readAup4ProjectSummary } from './aup4-profile.js';
import { AUP3_BINARY_XML_VERSION } from './aup3-profile.ts';
import { AUP4_BINARY_XML_VERSION, AUP4_MAX_BLOCK_SAMPLES, AUP4_SAMPLE_FORMAT_FLOAT32 } from './aup4-profile-values.js';
import { createAudacitySampleSummaries } from './aup4-sample-block.js';
import { createAup4DatabaseAdapter } from './aup4-database-sql.js';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

export const AUDACITY_CLOUD_INT16 = 0x00020001;
export const AUDACITY_CLOUD_INT24 = 0x00040001;

export type NativeCloudBlock = Readonly<{
	id: number;
	pcm: Float32Array<ArrayBuffer>;
	samples: Uint8Array<ArrayBuffer>;
	format: number;
}>;

export function nativeCloudDocument(metadata: Uint8Array) {
	if (metadata.length < 10 || metadata.length > AUDIOCOM_CLOUD_METADATA_BYTES) throw new Error('Invalid cloud project metadata.');
	const length = Number(new DataView(metadata.buffer, metadata.byteOffset, 8).getBigUint64(0, true));
	if (length < 1 || length >= metadata.length - 8) throw new Error('The cloud project dictionary is truncated.');
	const dictionary = metadata.subarray(8, 8 + length);
	const document = metadata.subarray(8 + length);
	const summary = readAup4ProjectSummary(decodeAudacityBinaryXml(dictionary, document).root);
	const format = summary.xmlVersion === AUP4_BINARY_XML_VERSION ? 'aup4' as const : summary.xmlVersion === AUP3_BINARY_XML_VERSION ? 'aup3' as const : null;
	if (!format) throw new Error('The cloud snapshot uses an unsupported Audacity document version.');
	return { dictionary, document, format };
}

/** Preserve block IDs and stored formats from the project's binary XML. */
export function restoreNativeCloudBlock(database: unknown, { id, pcm, samples, format }: NativeCloudBlock): void {
	const bytesPerSample = format === AUDACITY_CLOUD_INT16 ? 2 : 4;
	if (!isSafeIntegerInRange(id, 1, 0xffffffff) || !(pcm instanceof Float32Array)
		|| !(samples instanceof Uint8Array) || samples.length !== pcm.length * bytesPerSample
		|| !pcm.length || samples.length > AUP4_MAX_BLOCK_SAMPLES * 4
		|| ![AUDACITY_CLOUD_INT16, AUDACITY_CLOUD_INT24, AUP4_SAMPLE_FORMAT_FLOAT32].includes(format)
		|| !pcm.every(Number.isFinite)) throw new Error('Invalid cloud block.');
	const { summin, summax, sumrms, summary256, summary64k } = createAudacitySampleSummaries(pcm);
	createAup4DatabaseAdapter(database).exec(
		'INSERT INTO sampleblocks(blockid, sampleformat, summin, summax, sumrms, summary256, summary64k, samples) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
		[id, format, summin, summax, sumrms, summary256, summary64k, samples],
	);
}
