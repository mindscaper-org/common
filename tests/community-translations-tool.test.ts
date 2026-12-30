/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { writeTranslationCatalog } from '../scripts/i18n-ai/catalog.mjs';
import { importCommunityTranslationFile, exportCommunityTranslationPo } from '../scripts/community-translations.ts';
import { createContributionSnapshot, createTranslationDraft, updateTranslationDraft } from '../src/common/i18n/community-translations.ts';
import { withTestTempDirectory } from './helpers/test-temp-directory.ts';

test('JSON dry-run leaves catalogs untouched; applying writes only selected human keys and index', async () => {
	await withTestTempDirectory('scape-community-', async (directory) => {
		const catalogDirectory = join(directory, 'catalogs');
		await mkdir(catalogDirectory);
		const englishCopy = { save: 'Save', open: 'Open' };
		const snapshot = createContributionSnapshot('fr', englishCopy, englishCopy, null);
		let draft = updateTranslationDraft(createTranslationDraft(snapshot), snapshot, 'save', 'Enregistrer', 'Verb');
		draft = { ...updateTranslationDraft(draft, snapshot, 'open', 'Ouvrir'), contributor: 'Jane' };
		const file = join(directory, 'contribution.json');
		await writeFile(file, JSON.stringify(draft));
		const options = { file, englishCopy, catalogDirectory };
		const report = await importCommunityTranslationFile(options);
		assert.deepEqual(report.clean, ['open', 'save']);
		assert.deepEqual(report.diffs.find(({ key }) => key === 'save'), {
			key: 'save', source: 'Save', currentSource: 'Save', before: 'Save', current: 'Save',
			after: 'Enregistrer', origin: 'missing', note: 'Verb',
		});
		assert.deepEqual(await readdir(catalogDirectory), []);
		await assert.rejects(importCommunityTranslationFile({ ...options, apply: true }));
		await assert.rejects(importCommunityTranslationFile({ ...options, apply: true, keys: ['unknown'] }));
		const applied = await importCommunityTranslationFile({ ...options, apply: true, keys: ['save'] });
		assert.deepEqual(applied.applied, ['save']);
		const raw: unknown = JSON.parse(await readFile(join(catalogDirectory, 'fr.json'), 'utf8'));
		const catalog = raw as { entries: Record<string, unknown>; community: Record<string, { contributor: string; note: string }> };
		assert.deepEqual(catalog.entries, { save: ['human', 'Save', 'Enregistrer'] });
		assert.equal(catalog.community.save?.contributor, 'Jane');
		assert.equal(catalog.community.save?.note, 'Verb');
		assert.match(await readFile(join(catalogDirectory, 'index.js'), 'utf8'), /fr: \(\) => import/u);
		assert.deepEqual((await importCommunityTranslationFile(options)).conflicts, ['save']);
	});
});

test('PO ZIP round-trip imports only changed entries and supports German JSON catalog baselines', async () => {
	await withTestTempDirectory('scape-community-po-', async (directory) => {
		const englishCopy = { save: 'Save' };
		await writeTranslationCatalog({ locale: 'de', entries: { save: ['human', 'Save', 'Speichern'] } }, directory);
		const options = { englishCopy, catalogDirectory: directory };
		const output = join(directory, 'de.zip');
		await exportCommunityTranslationPo('de', output, options);
		assert.deepEqual((await importCommunityTranslationFile({ ...options, file: output })).clean, []);
		const archive = unzipSync(await readFile(output));
		assert.match(strFromU8(archive['messages.pot']!), /msgctxt "save"\nmsgid "Save"\nmsgstr ""/u);
		archive['messages.po'] = strToU8(strFromU8(archive['messages.po']!).replace('msgstr "Speichern"', 'msgstr "Sichern"'));
		await writeFile(output, zipSync(archive));
		const report = await importCommunityTranslationFile({ ...options, file: output, apply: true, keys: ['save'] });
		assert.deepEqual(report.clean, ['save']);
		const raw: unknown = JSON.parse(await readFile(join(directory, 'de.json'), 'utf8'));
		assert.deepEqual((raw as { entries: Record<string, unknown> }).entries, { save: ['human', 'Save', 'Sichern'] });
	});
});
