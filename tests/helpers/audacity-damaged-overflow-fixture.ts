/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAup3Fixture } from '../aup3-fixture.js';
import { audacityXmlChildren, decodeAudacityBinaryXml, encodeAudacityBinaryXml } from '../../src/common/editor/audacity-binary-xml.js';
import { firstSequence, SQL } from './aup4-database-harness.js';
import { createFixtureArray } from './generated-fixture-arrays.ts';

/** Damage a real SQLite overflow link without changing its readable payload prefix. */
export async function createAudacityDamagedOverflowFixture(missingBlocks?: 'after' | 'around'): Promise<Uint8Array<ArrayBuffer>> {
	const samples = createFixtureArray(8192, (index) => index % 2 ? -0.5 : 0.25);
	const before = missingBlocks === 'around' ? [{ id: 3, samples: [0.25], missing: true }] : [];
	const blocks = [...before, { id: 1, samples, omitStart: before.length > 0 },
		{ id: 2, samples: [0.25, 0.5, 0.75], missing: true, omitStart: true }];
	const bytes = await createAup3Fixture({ tracks: [{ name: 'Damaged music', clips: [{ offset: 2,
		...(missingBlocks ? { blocks } : { samples }),
	}] }] });
	return breakOverflowChains(bytes, 1);
}

export async function createAudacityDamagedNonfiniteFixture(clipFrames: number): Promise<Uint8Array<ArrayBuffer>> {
	const samples = createFixtureArray(8192, (index) => index < clipFrames ? (index % 2 ? -Infinity : Infinity) : 0.25);
	const bytes = await createAup3Fixture({ tracks: [{ clips: [{ offset: 2, declaredSamples: clipFrames, samples }] }] });
	return breakOverflowChains(bytes, 1);
}

export async function createAudacitySharedNonfiniteTailsFixture(damageOverflow: boolean): Promise<Uint8Array<ArrayBuffer>> {
	const samples = createFixtureArray(8192, (index) => index >= 64 && index % 4 === 0
		? Infinity : index % 2 ? -0.125 : 0.25);
	const clips = [64, 128, 64, 128].map((declaredSamples, index) => ({
		declaredSamples, offset: index + 2, blocks: [{ id: 1, missing: index !== 0, samples }],
	}));
	const bytes = await createAup3Fixture({ tracks: [{ clips }] });
	return damageOverflow ? breakOverflowChains(bytes, 1) : Uint8Array.from(bytes);
}

/** Two live rows surround an intact middle block whose position must be proved. */
export async function createAudacityDamagedNeighborsFixture(authoredMiddleLength: boolean): Promise<Uint8Array<ArrayBuffer>> {
	const bytes = await createAup3Fixture({ SQL, tracks: [{ name: 'Damaged neighbors', clips: [{ offset: 2, blocks: [
		{ id: 4, samples: [0.75], missing: true },
		{ id: 1, samples: createFixtureArray(8192, (index) => index % 2 ? -0.5 : 0.25), omitStart: true },
		{ id: 2, samples: [0.125, -0.125], omitStart: true },
		{ id: 3, samples: createFixtureArray(10_000, (index) => index % 2 ? 0.5 : -0.25), omitStart: true },
	] }] }] });
	const database = new SQL.Database(bytes);
	try {
		const [dictionary, document] = database.exec('SELECT dict, doc FROM project')[0]!.values[0]!;
		const { root } = decodeAudacityBinaryXml(dictionary, document);
		const blocks = audacityXmlChildren(firstSequence(root), 'waveblock');
		blocks[0].content.unshift({ kind: 'attribute', name: 'length', type: 'long-long', value: 1 });
		if (authoredMiddleLength) blocks[2].content.unshift({ kind: 'attribute', name: 'length', type: 'long-long', value: 2 });
		const encoded = encodeAudacityBinaryXml(root);
		database.run('UPDATE project SET dict = ?, doc = ?', [encoded.dictionary, encoded.document]);
		return breakOverflowChains(database.export(), 2);
	} finally { database.close(); }
}

function breakOverflowChains(bytes: Uint8Array, rowCount: number): Uint8Array<ArrayBuffer> {
	const directory = mkdtempSync(join(tmpdir(), 'scape-page-recovery-'));
	try {
		const source = join(directory, 'damaged.aup3');
		writeFileSync(source, bytes);
		const native = new DatabaseSync(source, { readOnly: true });
		let overflow;
		try { overflow = native.prepare("SELECT pageno FROM dbstat WHERE name='sampleblocks' AND pagetype='overflow' AND path LIKE '%+000000'").all(); }
		finally { native.close(); }
		assert.equal(overflow.length, rowCount);
		const damaged = readFileSync(source), encodedSize = damaged.readUInt16BE(16);
		const pageSize = encodedSize === 1 ? 65536 : encodedSize;
		for (const { pageno } of overflow) damaged.writeUInt32BE(0, (Number(pageno) - 1) * pageSize);
		return new Uint8Array(damaged);
	} finally { rmSync(directory, { recursive: true, force: true }); }
}
