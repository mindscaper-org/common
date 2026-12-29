/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { recoverAudacityProjectWithPages } from '../src/common/editor/audacity-project-page-recovery.ts';
import { recoverAudacityProjectDatabase } from '../src/common/editor/audacity-project-recovery.ts';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { upgradeAudacityProjectDatabase } from '../src/common/editor/aup4-database.js';
import { streamAup4SourceAudio } from '../src/common/editor/aup4-import-audio.ts';
import { estimateProjectRevisionPublication } from '../src/common/editor/project-publication-admission.ts';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { createAup3Fixture } from './aup3-fixture.js';
import { SQL } from './helpers/aup4-database-harness.js';
import { createAudacityDamagedNeighborsFixture, createAudacityDamagedNonfiniteFixture, createAudacityDamagedOverflowFixture,
	createAudacitySharedNonfiniteTailsFixture } from './helpers/audacity-damaged-overflow-fixture.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

test('normal Audacity recovery salvages broken overflow prefixes and streams exact silence for their tails', async () => {
	const damaged = await createAudacityDamagedOverflowFixture();
	const before = damaged.slice();
	const database = new SQL.Database(damaged);
	try {
		const recovered = await recoverAudacityProjectWithPages(database, new Blob([damaged]));
		const decoded = await decodeAudacityProjectTree(recovered.validation.document.root,
			() => assert.fail('planning must not read PCM'), { planAudio: true, recover: true });
		assert.equal(decoded.project.clips[0].timelineStartFrame, 96000);
		const samples: number[] = [];
		const plan = decoded.sources[0]!;
		assert.ok('channelPlans' in plan);
		for await (const channels of streamAup4SourceAudio(plan, recovered.readSamples)) samples.push(...channels[0]!);
		assert.equal(samples.length, 8192);
		const firstSilent = samples.indexOf(0);
		assert.ok(firstSilent > 0 && firstSilent < 8192);
		assert.deepEqual(samples.slice(0, firstSilent), createFixtureArray(firstSilent, (index) => index % 2 ? -0.5 : 0.25));
		assert.ok(samples.slice(firstSilent).every(sample => sample === 0));
		const loss = recovered.validation.compatibilityReport.items.find(item => item.code === 'RECOVERED_AUDIO_SILENCE');
		assert.equal(loss?.data.silentFrames, 8192 - firstSilent);
		assert.ok(recovered.validation.compatibilityReport.items.some(item => item.code === 'RECOVERED_SQLITE_PAGE_AUDIO'));
		assert.deepEqual(damaged, before);
	} finally { database.close(); }
});

for (const clipFrames of [8192, 64]) test(`Audacity recovery does not claim recovered audio when all ${clipFrames} referenced samples are unavailable`, async () => {
	const bytes = await createAudacityDamagedNonfiniteFixture(clipFrames);
	const before = bytes.slice();
	const database = new SQL.Database(bytes);
	try {
		const recovered = await recoverAudacityProjectWithPages(database, new Blob([bytes]));
		const decoded = await decodeAudacityProjectTree(recovered.validation.document.root,
			() => assert.fail('planning must not read PCM'), { planAudio: true, recover: true });
		assert.deepEqual([decoded.project.clips[0].timelineStartFrame, decoded.project.clips[0].durationFrames], [96_000, clipFrames]);
		const plan = decoded.sources[0]!;
		assert.ok('channelPlans' in plan);
		let count = 0;
		for await (const chunk of streamAup4SourceAudio(plan, recovered.readSamples)) {
			assert.ok(chunk[0]!.every(sample => sample === 0));
			count += chunk[0]!.length;
		}
		assert.equal(count, clipFrames);
		assert.equal(recovered.validation.compatibilityReport.items.find(item => item.code === 'RECOVERED_AUDIO_SILENCE')?.data.silentFrames, clipFrames);
		assert.ok(!recovered.validation.compatibilityReport.items.some(item => item.code === 'RECOVERED_SQLITE_PAGE_AUDIO'));
		assert.deepEqual(bytes, before);
	} finally { database.close(); }
});

for (const damageOverflow of [false, true]) test(`Audacity recovery reports exact nonfinite losses inside each ${damageOverflow ? 'live-page' : 'SQL'} reference`, async () => {
	const bytes = await createAudacitySharedNonfiniteTailsFixture(damageOverflow);
	const before = bytes.slice();
	const database = new SQL.Database(bytes);
	try {
		const recovered = await recoverAudacityProjectWithPages(database, new Blob([bytes]));
		const decoded = await decodeAudacityProjectTree(recovered.validation.document.root,
			() => assert.fail('planning must not read PCM'), { planAudio: true, recover: true });
		assert.deepEqual(decoded.project.clips.map(clip =>
			[clip.timelineStartFrame, clip.durationFrames]), [[96_000, 64], [144_000, 128], [192_000, 64], [240_000, 128]]);
		assert.equal(decoded.sources.length, 2);
		for (const plan of decoded.sources) {
			assert.ok('channelPlans' in plan);
			const pcm: number[] = [];
			for await (const chunk of streamAup4SourceAudio(plan, recovered.readSamples)) pcm.push(...chunk[0]!);
			assert.deepEqual(pcm, createFixtureArray(plan.frameCount, (index) => index >= 64 && index % 4 === 0
				? 0 : index % 2 ? -0.125 : 0.25));
		}
		const losses = recovered.validation.compatibilityReport.items.filter(item => item.code === 'RECOVERED_AUDIO_SILENCE');
		assert.deepEqual(losses.map(item => [item.scope.clipIndex, item.data.silentFrames]), [[1, 16], [3, 16]]);
		assert.deepEqual(recovered.validation.issues.filter(item => item.code === 'RECOVERED_AUDIO_SILENCE').map(item => item.message),
			losses.map(item => item.message));
		assert.deepEqual(bytes, before);
	} finally { database.close(); }
});

test('raw-page recovery restores readable audio inside an originally grouped loss with a verified extent', async () => {
	const damaged = await createAudacityDamagedOverflowFixture('after');
	const before = damaged.slice();
	const database = new SQL.Database(damaged);
	try {
		const preliminary = recoverAudacityProjectDatabase(database);
		const missing = preliminary.compatibilityReport.items.find(item => item.code === 'RECOVERED_AUDIO_SILENCE');
		assert.deepEqual([missing?.data.blockIds, missing?.data.silentFrames], [[1, 2], 8195]);
		const recovered = await recoverAudacityProjectWithPages(database, new Blob([damaged]));
		const decoded = await decodeAudacityProjectTree(recovered.validation.document.root,
			() => assert.fail('planning must not read PCM'), { planAudio: true, recover: true });
		assert.equal(decoded.project.clips[0]?.durationFrames, 8195);
		const plan = decoded.sources[0]!;
		assert.ok('channelPlans' in plan);
		assert.deepEqual(plan.channelPlans[0]?.blocks.map(({ blockId, start, frameCount }) => [blockId, start, frameCount]), [[1, 0, 8192], [-3, 8192, 3]]);
		const samples: number[] = [];
		for await (const channels of streamAup4SourceAudio(plan, recovered.readSamples)) samples.push(...channels[0]!);
		const firstSilent = samples.indexOf(0);
		assert.ok(firstSilent > 0 && firstSilent < 8192);
		assert.deepEqual(samples.slice(0, firstSilent), createFixtureArray(firstSilent, (index) => index % 2 ? -0.5 : 0.25));
		assert.deepEqual(samples.slice(firstSilent), new Array(8195 - firstSilent).fill(0));
		assert.ok(recovered.validation.compatibilityReport.items.some(item => item.code === 'RECOVERED_SQLITE_PAGE_AUDIO'));
		assert.deepEqual(damaged, before);
	} finally { database.close(); }
});

test('raw-page recovery reports an unplaceable readable middle block without claiming it was recovered into the edit', async () => {
	const damaged = await createAudacityDamagedOverflowFixture('around');
	const database = new SQL.Database(damaged);
	try {
		const recovered = await recoverAudacityProjectWithPages(database, new Blob([damaged]));
		assert.ok(recovered.validation.compatibilityReport.items.some(item => item.code === 'RECOVERY_CLIP_OMITTED' && /Readable audio between unavailable blocks/u.test(item.message)));
		assert.ok(!recovered.validation.compatibilityReport.items.some(item => item.code === 'RECOVERED_SQLITE_PAGE_AUDIO'));
	} finally { database.close(); }
});

for (const authoredMiddleLength of [true, false]) test(`ordinary Audacity recovery verifies missing extents around PCM with ${authoredMiddleLength ? 'authored' : 'live-page'} middle geometry`, async () => {
	const bytes = await createAudacityDamagedNeighborsFixture(authoredMiddleLength);
	const before = bytes.slice();
	const database = new SQL.Database(bytes);
	try {
		const preliminary = recoverAudacityProjectDatabase(database);
		assert.ok(preliminary.compatibilityReport.items.some(item => item.code === 'RECOVERY_CLIP_OMITTED'));
		const recovered = await recoverAudacityProjectWithPages(database, new Blob([bytes]));
		const decoded = await decodeAudacityProjectTree(recovered.validation.document.root,
			() => assert.fail('planning must not read PCM'), { planAudio: true, recover: true });
		const clip = decoded.project.clips[0];
		assert.ok(clip);
		assert.deepEqual([clip.timelineStartFrame, clip.durationFrames], [96_000, 18_195]);
		assert.ok(!recovered.validation.compatibilityReport.items.some(item => item.code === 'RECOVERY_CLIP_OMITTED'));
		assert.equal(recovered.validation.compatibilityReport.items.find(item => item.code === 'RECOVERED_SQLITE_PAGE_AUDIO')?.data.blocks, 2);
		const plan = decoded.sources[0]!;
		assert.ok('channelPlans' in plan);
		const samples: number[] = [];
		for await (const channels of streamAup4SourceAudio(plan, recovered.readSamples)) samples.push(...channels[0]!);
		assert.equal(samples.length, 18_195);
		assert.equal(samples[0], 0);
		assert.deepEqual(samples.slice(8193, 8195), [0.125, -0.125]);
		const leftPrefix = samples.indexOf(0, 1);
		const rightPrefix = samples.indexOf(0, 8195);
		assert.ok(leftPrefix > 1 && leftPrefix < 8193);
		assert.ok(rightPrefix > 8195 && rightPrefix < samples.length);
		assert.deepEqual(samples.slice(1, leftPrefix), createFixtureArray(leftPrefix - 1, (index) => index % 2 ? -0.5 : 0.25));
		assert.deepEqual(samples.slice(8195, rightPrefix), createFixtureArray(rightPrefix - 8195, (index) => index % 2 ? 0.5 : -0.25));
		assert.ok(samples.slice(leftPrefix, 8193).every(sample => sample === 0));
		assert.ok(samples.slice(rightPrefix).every(sample => sample === 0));
		assert.deepEqual(bytes, before);
	} finally { database.close(); }
});

test('editing recovery checks separate ambiguous ranges and leaves genuinely absent row positions unresolved', async () => {
	const bytes = await createAup3Fixture({ tracks: [{ clips: [{ blocks: [
		{ id: 1, samples: [0.25, 0.25], missing: true }, { id: 2, samples: [0.125], omitStart: true },
		{ id: 3, samples: [0.25], missing: true, omitStart: true },
		{ id: 4, samples: [-0.25], missing: true }, { id: 5, samples: [-0.125], omitStart: true },
		{ id: 6, samples: [-0.25, -0.25], missing: true, omitStart: true },
	] }] }] });
	const database = new SQL.Database(bytes);
	try {
		const recovered = await recoverAudacityProjectWithPages(database, new Blob([bytes]));
		assert.deepEqual([...recovered.validation.recovery.unresolvedPageExtents], [1, 3, 4, 6]);
		assert.ok(recovered.validation.compatibilityReport.items.some(item => item.code === 'RECOVERY_CLIP_OMITTED'));
		assert.ok(!recovered.validation.compatibilityReport.items.some(item => ['RECOVERED_AUDIO_SILENCE', 'RECOVERED_SQLITE_PAGE_AUDIO'].includes(item.code)));
	} finally { database.close(); }
});

test('a large Audacity project retains editable audio and timing within the editor document limits', async () => {
	const bytes = await createAup3Fixture({ tracks: [{ name: 'Long edit', clips: createFixtureArray(771, (index) => ({
		offset: index * 2, samples: [0.25, -0.5], envelope: true,
	})) }] });
	const database = new SQL.Database(bytes);
	try {
		const { validation } = upgradeAudacityProjectDatabase(database);
		for (const recover of [false, true]) {
			const decoded = await decodeAudacityProjectTree(validation.document.root, () => assert.fail(), { planAudio: true, recover });
			assert.equal(decoded.project.tracks[0].name, 'Long edit');
			assert.equal(decoded.project.clips.length, 771);
			assert.equal(decoded.project.clips[770].timelineStartFrame, 1540 * 48000);
			assert.equal(decoded.project.clips[770].durationFrames, 2);
			assert.ok(decoded.project.clips[770].opaqueExtensions.aup4Envelope);
			const code = recover ? 'RECOVERY_NATIVE_CLIP_METADATA_OMITTED' : 'NATIVE_CLIP_METADATA_OMITTED';
			assert.ok(decoded.compatibilityReport.items.some((item: { code: string }) => item.code === code));
			assert.doesNotThrow(() => estimateProjectRevisionPublication(importSoundscaperAudacityProject(decoded.project)));
		}
	} finally { database.close(); }
});

test('page recovery propagates cancellation and source failures instead of certifying them as audio loss', async () => {
	const bytes = await createAudacityDamagedOverflowFixture();
	const database = new SQL.Database(bytes);
	try {
		await assert.rejects(recoverAudacityProjectWithPages(database, { size: bytes.length,
			slice() { throw new Error('source disconnected'); } }), /source disconnected/);
		let reads = 0;
		await assert.rejects(recoverAudacityProjectWithPages(database, { size: bytes.length,
			slice(start, end) { reads++; return new Blob([bytes.subarray(start, end)]); } }, {
			checkCancelled() { if (reads) throw new DOMException('cancelled', 'AbortError'); }, progress() {},
		}), { name: 'AbortError' });
	} finally { database.close(); }
});
