/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import test from 'node:test';
import { msiPackageVersion, prepareMsiProject, stageLongMsiSources } from '../scripts/lib/desktop-msi-project.ts';

test('MSI versions preserve date/build/channel order within all three native field limits', () => {
	assert.equal(msiPackageVersion('Soundscaper-rc.2026.Nov.11.a'), '38.83.2');
	assert.equal(msiPackageVersion('Framescaper.2026.Nov.11.a'), '38.83.3');
	const versions = ['Soundscaper-alpha.2026.Nov.11.a', 'Soundscaper-beta.2026.Nov.11.a', 'Soundscaper-rc.2026.Nov.11.a',
		'Soundscaper.2026.Nov.11.a', 'Soundscaper-alpha.2026.Nov.11.b', 'Soundscaper-alpha.2026.Nov.12.a',
		'Soundscaper.2026.Dec.31.a', 'Soundscaper-alpha.2027.Jan.1.a'];
	const numbers = versions.map(value => msiPackageVersion(value).split('.').map(Number));
	for (let i = 1; i < numbers.length; i++) {
		const a = numbers[i - 1]!, b = numbers[i]!;
		const different = a.findIndex((part, index) => part !== b[index]);
		assert.ok(different >= 0 && a[different]! < b[different]!);
		assert.ok(b[0]! <= 255 && b[1]! <= 255 && b[2]! <= 65535);
	}
	assert.throws(() => msiPackageVersion('Soundscaper.1999.Dec.31.a'), /range/u);
	assert.throws(() => msiPackageVersion('Soundscaper.2180.Jan.1.a'), /range/u);
});

test('the generated WiX project registers MSI ownership without changing application version metadata', () => {
	const input = '<Product Name="Soundscaper" Version="2026.1111.2.0"><ComponentGroup Id="ProductComponents" Directory="APPLICATIONFOLDER"></ComponentGroup></Product>';
	const output = prepareMsiProject(input, 'soundscaper', 'Soundscaper-rc.2026.Nov.11.a');
	assert.match(output, /Version="38\.83\.2"/u);
	assert.match(output, /Key="Software\\Mindscaper\\Soundscaper\\Installation"/u);
	assert.match(output, /Name="ManagedByWindowsInstaller" Type="integer" Value="1"/u);
	assert.match(output, /Root="HKLM"/u);
	assert.throws(() => prepareMsiProject(input, 'framescaper', 'Framescaper.2026.Nov.11.a'), /product/u);
	assert.throws(() => prepareMsiProject('<invalid/>', 'soundscaper', 'Soundscaper.2026.Nov.11.a'), /project/u);
});

test('MSI replacement runs the EXE migration after elevation and before installing new files', () => {
	for (const product of ['Soundscaper', 'Framescaper']) {
		const input = `<Product Name="${product}" Version="2026.1111.2.0"><ComponentGroup Id="ProductComponents" Directory="APPLICATIONFOLDER"></ComponentGroup></Product>`;
		const output = prepareMsiProject(input, product.toLowerCase(), `${product}-rc.2026.Nov.11.a`);
		assert.match(output, /<DialogRef Id="ErrorDlg"\/>/u);
		assert.match(output, /<CustomAction Id="RetireLegacyNsis" Directory="System64Folder" ExeCommand="[^"]+ -EncodedCommand [A-Za-z0-9+/=]+" Execute="deferred" Impersonate="no" Return="check"\/>/u);
		assert.match(output, /<Custom Action="RetireLegacyNsis" Before="InstallFiles">NOT Installed<\/Custom>/u);
		const payload = /-EncodedCommand ([A-Za-z0-9+/=]+)"/u.exec(output)?.[1];
		assert.ok(payload);
		const script = Buffer.from(payload, 'base64').toString('utf16le');
		assert.match(script, /\$scratch = Join-Path \(\[IO.Path\]::GetDirectoryName\(\$location\)\)/u);
		const scratchLength = /\[IO.Path\]::GetRandomFileName\(\)\.Substring\(0, (\d+)\)/u.exec(script)?.[1];
		assert.ok(scratchLength, 'The same-volume staging directory needs a fixed name length');
		const notes = String.raw`resources\runtime\native\soundscaper-professional-host\win-arm64\runtime\instrument-data\surge-xt\tuning_library\Equal Linear Temperaments 17-71\A collection of Equal Linear-Temperaments 17-71 - Notes.pdf`;
		const staged = win32.join('C:\\Program Files', 'a'.repeat(Number(scratchLength)), 'nsaFFFF.tmp', 'old-install', notes);
		assert.ok(staged.length < 260, 'NSIS must be able to rename the Windows ARM64 payload into its plugin directory');
		assert.match(script, /Assert-ProtectedPath \$scratch \$true[\s\S]+\$env:TEMP = \$scratch\n {4}\$env:TMP = \$scratch[\s\S]+--updated _\?=\$location/u);
		assert.doesNotMatch(output, /<Condition[^\n]+EXE installation|\bLIMITUI\b/u);
	}
});

test('WiX binds long source paths from short aliases while retaining installed names', async context => {
	const root = await mkdtemp(join(tmpdir(), 'desktop-msi-source-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const applicationRoot = join(root, 'win-arm64-unpacked');
	const projectDirectory = join(root, '__msi-arm64');
	const first = 'a'.repeat(115), second = 'b'.repeat(115);
	const longSource = join(applicationRoot, first, second, 'A & B.pdf');
	await mkdir(join(applicationRoot, first, second), { recursive: true });
	await mkdir(projectDirectory);
	await writeFile(longSource, 'tuning notes');
	const shortFile = '<File Name="short.txt" Source="$(var.appDir)\\short.txt"/>';
	const output = await stageLongMsiSources(shortFile
		+ `<File Name="A &amp; B.pdf" Source="$(var.appDir)\\${first}\\${second}\\A &amp; B.pdf"/>`,
	join(projectDirectory, 'project.wxs'), applicationRoot);
	assert.ok(output.startsWith(shortFile));
	const alias = /<File Name="A &amp; B\.pdf" Source="([^"]+)"/u.exec(output)?.[1];
	assert.ok(alias);
	assert.ok(alias.startsWith(projectDirectory) && alias.length < 260);
	assert.equal(await readFile(alias, 'utf8'), 'tuning notes');
});

test('each product ships silent per-machine MSI configuration and policy templates', async () => {
	const { execFileSync } = await import('node:child_process');
	for (const product of ['soundscaper', 'framescaper']) {
		const config = JSON.parse(execFileSync(process.execPath, ['-e', "console.log(JSON.stringify(require('./config/electron/electron-builder.config.cjs')))"],
			{ cwd: new URL('..', import.meta.url), env: { ...process.env, SCAPE_PRODUCT: product, SCAPE_MAC_SIGNING: 'false', SCAPE_WIN_SIGNING: 'none' }, encoding: 'utf8' }));
		assert.ok(config.win.target.includes('msi'));
		assert.equal(config.msi.perMachine, true);
		assert.equal(config.msi.oneClick, true);
		assert.deepEqual(config.msi.additionalLightArgs, ['-ext', 'WixUIExtension']);
		assert.equal(config.msi.runAfterFinish, false);
		assert.ok(config.msi.upgradeCode);
		assert.equal(config.msiProjectCreated, './scripts/desktop-msi-project.mjs');
		const admx = await readFile(new URL(`../desktop/policies/${product}.admx`, import.meta.url), 'utf8');
		assert.match(admx, /class="Both"/u);
		assert.match(admx, /LaunchPreferences/u);
		assert.match(admx, /ApplicationUpdatesAllowed/u);
	}
});
