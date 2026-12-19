/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';

import { readDawprojectArchive, writeDawprojectArchive } from '../src/common/editor/dawproject-archive.ts';
import { parseDawprojectDocument } from '../src/common/editor/dawproject-import.ts';
import { readDawprojectDeviceStates } from '../src/common/editor/dawproject-import-device-states.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { inspectWavBlobPcm } from '../src/common/editor/wav-import.js';
import { deferred } from './helpers/async-test-control.ts';

const PROJECT_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Project version="1.0"><Application name="t" version="1"/></Project>\n';
const METADATA_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<MetaData><Title>T</Title></MetaData>\n';

function wavBlob(frames: number): Blob {
	const left = new Float32Array(frames).map((_, index) => Math.sin(index / 7));
	return new Blob([encodeWav([left, left], { sampleRate: 48_000, float: true }) as Uint8Array<ArrayBuffer>], { type: 'audio/wav' });
}

test('an archive round-trips its documents and embedded media byte for byte', async () => {
	const audio = wavBlob(1_000);
	const archive = await writeDawprojectArchive({
		projectXml: PROJECT_XML,
		metadataXml: METADATA_XML,
		files: [{ path: 'audio/001-take.wav', blob: audio }],
	});
	assert.equal(archive.type, 'application/zip');
	const read = await readDawprojectArchive(archive);
	try {
		assert.equal(read.projectXml, PROJECT_XML);
		assert.equal(read.metadataXml, METADATA_XML);
		assert.deepEqual([...read.entryNames].sort(), ['audio/001-take.wav', 'metadata.xml', 'project.xml']);
		assert.equal(read.entrySize('audio/001-take.wav'), audio.size);
		const entry = await read.readEntry('audio/001-take.wav');
		assert.ok(entry);
		assert.deepEqual(new Uint8Array(await entry.arrayBuffer()), new Uint8Array(await audio.arrayBuffer()));
		const descriptor = await inspectWavBlobPcm(entry);
		assert.equal(descriptor.frameCount, 1_000);
		assert.equal(descriptor.channelCount, 2);
		assert.equal(await read.readEntry('audio/none.wav'), null);
	} finally {
		await read.close();
	}
});

test('desktop archive streams embedded media to a temporary disk-backed File and cleans it up', async () => {
	const media = wavBlob(1_000);
	const archive = await writeDawprojectArchive({ projectXml: PROJECT_XML, metadataXml: '',
		files: [{ path: 'audio/take.wav', blob: media }] });
	const files = new Map<string, ArrayBuffer[]>();
	let removals = 0;
	const directory = {
		async getFileHandle(name: string) {
			files.set(name, []);
			return { createWritable: async () => new WritableStream<Uint8Array>({
				write(chunk) { files.get(name)!.push(chunk.slice().buffer as ArrayBuffer); },
			}), getFile: async () => new File(files.get(name)!, name) };
		},
		async removeEntry(name: string) {
			if (removals++ === 0) throw new DOMException('Temporary file busy', 'InvalidStateError');
			files.delete(name);
		},
	} as unknown as FileSystemDirectoryHandle;
	const read = await readDawprojectArchive(archive, { temporaryDirectory: directory });
	const entry = await read.readEntry('audio/take.wav');
	assert.ok(entry instanceof File);
	assert.deepEqual(new Uint8Array(await entry.arrayBuffer()), new Uint8Array(await media.arrayBuffer()));
	assert.equal(files.size, 1);
	await read.releaseEntry('audio/take.wav');
	assert.equal(removals, 2);
	assert.equal(files.size, 0);
	await read.close();
	assert.equal(files.size, 0);
});

for (const stage of ['file', 'unsupported', 'writer', 'write', 'close', 'readback', 'missing', 'extent'] as const) test(`a temporary ${stage} storage failure uses the admitted memory reader`, async () => {
	const media = wavBlob(1_000), path = 'audio/take.wav';
	const input = await writeDawprojectArchive({ projectXml: PROJECT_XML, metadataXml: '', files: [{ path, blob: media }] });
	const present = new Set<string>();
	const failure = new DOMException('Temporary storage unavailable', 'QuotaExceededError');
	let admissions = 0;
	const directory = {
		async getFileHandle(name: string) {
			if (stage === 'file') throw failure;
			present.add(name);
			if (stage === 'unsupported') return {};
			return {
				async createWritable() {
					if (stage === 'writer') throw failure;
					return new WritableStream<Uint8Array>({
						write() { if (stage === 'write') throw failure; },
						close() { if (stage === 'close') throw failure; },
					});
				},
				async getFile() {
					if (stage === 'extent') return new File([], name);
					if (stage === 'missing') { present.delete(name); throw new DOMException('Temporary file vanished', 'NotFoundError'); }
					throw failure;
				},
			};
		},
		async removeEntry(name: string) {
			if (!present.delete(name)) throw new DOMException('Already gone', 'NotFoundError');
		},
	} as unknown as FileSystemDirectoryHandle;
	const archive = await readDawprojectArchive(input, { temporaryDirectory: directory });
	try {
		const entry = await archive.readEntry(path, {
			admitMemoryFallback(bytes: number) {
				admissions++;
				assert.equal(bytes, media.size);
				assert.equal(present.size, 0, 'retire a partial file before selecting a memory reader');
			},
		});
		assert.ok(entry);
		assert.deepEqual(new Uint8Array(await entry.arrayBuffer()), new Uint8Array(await media.arrayBuffer()));
		assert.equal(admissions, 1);
	} finally { await archive.close(); }
});

test('closing a DAWproject archive retires a temporary file granted by a pending request', async () => {
	const path = 'audio/take.wav';
	const input = await writeDawprojectArchive({ projectXml: PROJECT_XML, metadataXml: '', files: [{ path, blob: wavBlob(12) }] });
	const requested = deferred<string>();
	const grant = deferred<void>();
	const removed: string[] = [];
	const directory = {
		async getFileHandle(name: string) {
			requested.resolve(name);
			await grant.promise;
			return { async createWritable() { assert.fail('A closed archive cannot start a writer'); } };
		},
		async removeEntry(name: string) { removed.push(name); },
	} as unknown as FileSystemDirectoryHandle;
	const archive = await readDawprojectArchive(input, { temporaryDirectory: directory });
	const settled = assert.rejects(archive.readEntry(path), /archive is closed/u);
	const name = await requested.promise;
	await archive.close();
	grant.resolve();
	await settled;
	assert.deepEqual(removed, [name]);
});

test('DAWproject fallback requires memory admission and honors cancellation after admission', async () => {
	const path = 'audio/take.wav';
	const input = await writeDawprojectArchive({ projectXml: PROJECT_XML, metadataXml: '', files: [{ path, blob: wavBlob(12) }] });
	const controller = new AbortController();
	const storageError = new DOMException('Temporary storage unavailable', 'QuotaExceededError');
	const canceled = new DOMException('Import canceled', 'AbortError');
	const directory = { async getFileHandle() { throw storageError; } } as unknown as FileSystemDirectoryHandle;
	const archive = await readDawprojectArchive(input, { temporaryDirectory: directory, signal: controller.signal });
	try {
		await assert.rejects(archive.readEntry(path), error => error === storageError);
		const tooLarge = new RangeError('The source exceeds the admitted memory window');
		await assert.rejects(archive.readEntry(path, { admitMemoryFallback() { throw tooLarge; } }), error => error === tooLarge);
		await assert.rejects(archive.readEntry(path, { async admitMemoryFallback() { controller.abort(canceled); } }), error => error === canceled);
	} finally { await archive.close(); }
});

test('DAWproject keeps both errors when discarding a failed temporary write and retries cleanup on close', async () => {
	const path = 'audio/take.wav';
	const input = await writeDawprojectArchive({ projectXml: PROJECT_XML, metadataXml: '', files: [{ path, blob: wavBlob(12) }] });
	const quota = new DOMException('Temporary storage unavailable', 'QuotaExceededError');
	const busy = new DOMException('Temporary file busy', 'InvalidStateError');
	let cleanups = 0;
	const directory = {
		async getFileHandle() { return { async createWritable() { throw quota; } }; },
		async removeEntry() { if (++cleanups <= 2) throw busy; },
	} as unknown as FileSystemDirectoryHandle;
	const archive = await readDawprojectArchive(input, { temporaryDirectory: directory });
	try {
		await assert.rejects(archive.readEntry(path, { admitMemoryFallback() { assert.fail('Temporary cleanup is pending'); } }), error => {
			assert.ok(error instanceof AggregateError);
			assert.deepEqual(error.errors, [quota, busy]);
			return true;
		});
		assert.equal(cleanups, 2);
	} finally { await archive.close(); }
	assert.equal(cleanups, 3);
});

test('a same-named archive input failure retains its cause without switching readers', async () => {
	const path = 'audio/take.wav';
	const input = await writeDawprojectArchive({ projectXml: PROJECT_XML, metadataXml: '', files: [{ path, blob: wavBlob(12) }] });
	const unreadable = new DOMException('The archive member became unreadable', 'QuotaExceededError');
	let failInput = false, cleanups = 0;
	const archiveBlob = new class extends Blob {
		override slice(start?: number, end?: number, type?: string): Blob {
			if (failInput) throw unreadable;
			return super.slice(start, end, type);
		}
	}([input]);
	const directory = {
		async getFileHandle() { return { async createWritable() { return new WritableStream<Uint8Array>(); } }; },
		async removeEntry() { cleanups++; },
	} as unknown as FileSystemDirectoryHandle;
	const archive = await readDawprojectArchive(archiveBlob, { temporaryDirectory: directory });
	try {
		failInput = true;
		await assert.rejects(archive.readEntry(path, { admitMemoryFallback() { assert.fail('Input failures are terminal'); },
			onDamagedPayload() { assert.fail('An I/O error is not member corruption'); } }),
			error => error === unreadable);
		assert.equal(cleanups, 1);
	} finally { await archive.close(); }
});

test('a damaged stored member is discarded only on request and the healthy sibling still reads', async () => {
	const path = 'audio/damaged.wav', healthyPath = 'audio/healthy.wav';
	const bytes = Buffer.from(await wavBlob(12).arrayBuffer());
	const zip = Buffer.from(zipSync({ 'project.xml': Buffer.from(PROJECT_XML), [path]: bytes, [healthyPath]: bytes }, { level: 0 }));
	const start = zip.indexOf(bytes);
	assert.ok(start >= 0 && zip.lastIndexOf(bytes) > start);
	zip[start + 55] = zip[start + 55]! ^ 1;
	const files = new Map<string, Uint8Array<ArrayBuffer>[]>();
	const directory = {
		async getFileHandle(name: string) {
			const chunks: Uint8Array<ArrayBuffer>[] = [];
			files.set(name, chunks);
			return { async createWritable() { return new WritableStream<Uint8Array>({ write(chunk) { chunks.push(chunk.slice()); } }); },
				async getFile() { return new File(chunks, name); } };
		},
		async removeEntry(name: string) { assert.ok(files.delete(name)); },
	} as unknown as FileSystemDirectoryHandle;
	const archive = await readDawprojectArchive(new Blob([zip]), { temporaryDirectory: directory });
	try {
		await assert.rejects(archive.readEntry(path), /CRC32/u);
		assert.equal(files.size, 0);
		let notifications = 0;
		assert.equal(await archive.readEntry(path, {
			onDamagedPayload() { assert.equal(files.size, 0); notifications++; },
			admitMemoryFallback() { assert.fail('A damaged payload does not need another reader'); },
		}), null);
		assert.equal(notifications, 1);
		const healthy = await archive.readEntry(healthyPath);
		assert.ok(healthy instanceof File);
		assert.deepEqual(Buffer.from(await healthy.arrayBuffer()), bytes);
	} finally { await archive.close(); }
	assert.equal(files.size, 0);
});

test('a destination writer error matching the CRC diagnostic still propagates', async () => {
	const path = 'audio/take.wav';
	const input = await writeDawprojectArchive({ projectXml: PROJECT_XML, metadataXml: '', files: [{ path, blob: wavBlob(12) }] });
	const failure = new Error('Invalid CRC32');
	const directory = {
		async getFileHandle() { return { async createWritable() { return new WritableStream({ write() { throw failure; } }); } }; },
		async removeEntry() {},
	} as unknown as FileSystemDirectoryHandle;
	const archive = await readDawprojectArchive(input, { temporaryDirectory: directory });
	try {
		await assert.rejects(archive.readEntry(path, { onDamagedPayload() { assert.fail('A destination error is not member corruption'); } }),
			error => error === failure);
	} finally { await archive.close(); }
});

test('embedded DAWproject device state keeps its bytes when temporary storage is unavailable', async () => {
	const projectXml = '<Project version="1.0"><Structure><Track><Channel><Devices><ClapPlugin deviceName="Echo">'
		+ '<State path="presets/echo.state"/></ClapPlugin></Devices></Channel></Track></Structure></Project>';
	const input = await writeDawprojectArchive({ projectXml, metadataXml: '',
		files: [{ path: 'presets/echo.state', blob: new Blob([Uint8Array.of(0, 3, 255)]) }] });
	const directory = { async getFileHandle() { throw new DOMException('Storage exhausted', 'QuotaExceededError'); } } as unknown as FileSystemDirectoryHandle;
	const archive = await readDawprojectArchive(input, { temporaryDirectory: directory });
	try {
		const { states } = await readDawprojectDeviceStates(parseDawprojectDocument(projectXml), archive, () => undefined);
		assert.equal(states.get('presets/echo.state'), 'AAP/');
	} finally { await archive.close(); }
});

test('entry lookups tolerate the path spellings other applications write', async () => {
	const archive = await writeDawprojectArchive({
		projectXml: PROJECT_XML, metadataXml: METADATA_XML,
		files: [{ path: 'Audio/Take.wav', blob: wavBlob(10) }],
	});
	const read = await readDawprojectArchive(archive);
	try {
		assert.ok(await read.readEntry('./Audio/Take.wav'), 'a leading ./ is the same entry');
		assert.ok(await read.readEntry('Audio\\Take.wav'), 'a backslash path is the same entry');
		assert.ok(await read.readEntry('audio/take.wav'), 'case is forgiven when nothing else matches');
	} finally {
		await read.close();
	}
});

test('a project.xml with a byte order mark still parses as text', async () => {
	const archive = await writeDawprojectArchive({
		projectXml: `\uFEFF${PROJECT_XML}`, metadataXml: '', files: [],
	});
	const read = await readDawprojectArchive(archive);
	try {
		assert.equal(read.projectXml, PROJECT_XML);
		assert.equal(read.metadataXml, '', 'an empty metadata entry is empty, not missing');
	} finally {
		await read.close();
	}
});

test('DAWproject reads explicitly marked UTF-16 project and metadata XML', async () => {
	const projectXml = PROJECT_XML.replace('UTF-8', 'UTF-16');
	const metadataXml = METADATA_XML.replace('UTF-8', 'UTF-16').replace('>T<', '>Été 世界<');
	const littleEndian = Buffer.from(`\uFEFF${projectXml}`, 'utf16le');
	const bigEndian = Buffer.from(`\uFEFF${metadataXml}`, 'utf16le').swap16();
	const archive = new Blob([zipSync({ 'project.xml': littleEndian, 'metadata.xml': bigEndian })]);
	const read = await readDawprojectArchive(archive);
	try {
		assert.equal(read.projectXml, projectXml);
		assert.equal(read.metadataXml, metadataXml);
	} finally { await read.close(); }
});

test('non-ZIP input and archives exceeding the entry-count limit are refused', async () => {
	await assert.rejects(readDawprojectArchive(new Blob(['not a zip at all'])), /not a readable DAWproject ZIP/u);
	await assert.rejects(readDawprojectArchive(await writeDawprojectArchive({ projectXml: 'x', metadataXml: '', files: [] }), { maximumEntries: 1 }), /more than 1 entries/u);
});

test('an entry larger than the limit is refused before it is inflated', async () => {
	const archive = await writeDawprojectArchive({
		projectXml: PROJECT_XML, metadataXml: '', files: [{ path: 'audio/big.wav', blob: wavBlob(2_000) }],
	});
	const read = await readDawprojectArchive(archive, { maximumEntryBytes: 100 });
	try {
		await assert.rejects(read.readEntry('audio/big.wav'), /size warning threshold/u);
	} finally {
		await read.close();
	}
});

test('a DAWproject media-entry warning can be accepted for one read or canceled', async () => {
	const media = wavBlob(2_000);
	const blob = await writeDawprojectArchive({
		projectXml: PROJECT_XML, metadataXml: '', files: [{ path: 'audio/big.wav', blob: media }],
	});
	const warnings: number[] = [];
	const admitted = await readDawprojectArchive(blob, { maximumEntryBytes: 100,
		confirmFileSizeWarning: async (warning) => { warnings.push(warning.byteLength); return true; } });
	try {
		assert.equal((await admitted.readEntry('audio/big.wav'))?.size, media.size);
		assert.deepEqual(warnings, [media.size]);
	} finally { await admitted.close(); }
	const canceled = await readDawprojectArchive(blob, { maximumEntryBytes: 100,
		confirmFileSizeWarning: async () => false });
	try { await assert.rejects(canceled.readEntry('audio/big.wav'), { name: 'AbortError' }); }
	finally { await canceled.close(); }
});

test('an aborted signal stops both writing and reading', async () => {
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(writeDawprojectArchive({ projectXml: PROJECT_XML, metadataXml: '', files: [] }, { signal: controller.signal }));
	const archive = await writeDawprojectArchive({ projectXml: PROJECT_XML, metadataXml: '', files: [] });
	await assert.rejects(readDawprojectArchive(archive, { signal: controller.signal }));
});
