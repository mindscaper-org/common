/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { createOtioExport } from '../src/common/editor/otio-export.ts';
import { OmfObjectWriter, omfWaveSummary } from '../src/common/editor/omf-object-writer.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { prepareStreamedAudioImport } from '../src/common/editor/browser-streamed-audio-import.ts';
import { validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { createFramescaperProject } from '../src/framescaper/editor-project.ts';
import { FRAMESCAPER_PROJECT_RUNTIME_PROFILE } from '../src/framescaper/editor-project-runtime-profile.ts';
import { registerDesktopReadCapability } from '../src/common/editor/desktop-read-capability-registry.ts';
import { EDITOR_PROJECT_TASK_SCOPE } from '../src/common/editor/controller/shared/lifecycle.ts';
import { confirmFileSizeWarning } from '../src/common/editor/controller/shared/file-size-warning.ts';
import { deferred, remainsPending } from './helpers/async-test-control.ts';
import { hindenburgSession } from './helpers/hindenburg-import-fixture.ts';
import { soundcraftSession } from './helpers/native-daw-import-fixtures.ts';
import { proToolsFixture } from './helpers/protools-import-fixture.ts';

function timeline(storageKey = 'voice.wav') {
	const { text } = createOtioExport({ sequenceRate: { num: 25, den: 1 }, project: {
		id: 'fixture', title: 'Imported edit', sampleRate: 48_000,
		sources: [{ id: 'src', kind: 'audio', name: 'voice.wav', storageKey, frameCount: 48_000, sampleRate: 48_000, channelCount: 1 }],
		tracks: [{ id: 'track', type: 'audio', name: 'Voice', clipIds: ['clip'] }],
		clips: [{ id: 'clip', kind: 'audio', sourceId: 'src', title: 'Phrase', timelineStartFrame: 24_000, durationFrames: 24_000, sourceStartFrame: 12_000 }],
	} });
	return new File([text], 'edit.otio');
}
function companion(name = 'voice.wav') {
	return new File([encodeWav([new Float32Array(48_000).fill(0.25)], { sampleRate: 48_000, float: true }) as Uint8Array<ArrayBuffer>], name);
}
function uniqueIds() { let id = 0; return (prefix: string) => `${prefix}-${++id}`; }

function pathlessOtio(mediaReference: Readonly<Record<string, unknown>>) {
	return new File([JSON.stringify({ OTIO_SCHEMA: 'Timeline.1', name: 'Offline dialogue',
		tracks: { OTIO_SCHEMA: 'Stack.1', children: [{ OTIO_SCHEMA: 'Track.1', kind: 'Audio', children: [
			{ OTIO_SCHEMA: 'Clip.1', name: 'Voice.wav', source_range: { OTIO_SCHEMA: 'TimeRange.1',
				start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 12_000, rate: 48_000 },
				duration: { OTIO_SCHEMA: 'RationalTime.1', value: 24_000, rate: 48_000 } },
			media_reference: mediaReference },
		] }] } })], 'offline.otio');
}

function omfWithoutLocator(name: string, embedded?: Uint8Array) {
	const writer = new OmfObjectWriter();
	const head = writer.object('HEAD', 1), kind = writer.object('DDEF');
	writer.raw(head, 'HEAD:Version', 'VersionType', Uint8Array.of(2, 0));
	writer.text(kind, 'DDEF:DataKindID', 'omfi:data:Sound', 'UniqueName');
	const composition = writer.mob('CMOB', 'Unlocated recording'), source = writer.mob('SMOB', name);
	const descriptor = writer.object('WAVD');
	writer.raw(descriptor, 'WAVD:Summary', 'DataValue', omfWaveSummary(48_000, 1, 48_000));
	writer.rate(descriptor, 'MDFL:SampleRate', 48_000);
	writer.int(descriptor, 'MDFL:Length', 48_000);
	writer.ref(source, 'SMOB:MediaDescription', [descriptor]);
	writer.ref(source, 'MOBJ:Slots', [writer.slot(writer.sourceClip(kind, 48_000, 0), 48_000, 1, 'Source')], true);
	const cut = writer.sourceClip(kind, 24_000, source, 12_000);
	writer.ref(composition, 'MOBJ:Slots', [writer.slot(cut, 48_000, 1, 'Dialogue')], true);
	writer.ref(head, 'HEAD:Mobs', [composition, source], true);
	if (embedded) {
		const media = writer.object('WAVE');
		writer.uid(media, 'MDAT:MobID', source);
		writer.raw(media, 'WAVE:AudioData', 'DataValue', embedded);
		writer.ref(head, 'HEAD:MediaData', [media], true);
	}
	return new File([Uint8Array.from(writer.finish())], 'unlocated.omf');
}

test('timeline open keeps an offline edit with its source offsets and an import report', async () => {
	const fixture = createFixture({ createStableId: uniqueIds() });
	const result = await createNativeProjectService(fixture.runtime).openInterchange(timeline());
	assert.ok(result);
	assert.equal(result.project.title, 'Imported edit');
	assert.equal(result.project.clips.length, 1);
	assert.doesNotThrow(() => validateCurrentAudioEditorProject(result.project));
	assert.ok(result.report.items.some(item => item.disposition === 'missing'));
	assert.equal(fixture.state.importing, false);
	assert.equal(fixture.runtime.state.deliveryReport, result.report);
});

for (const desktop of [false, true]) test(`retiring a held ${desktop ? 'desktop' : 'browser'} timeline read handles its owning project`, async () => {
	const readStarted = deferred<void>(), read = deferred<void>();
	const fixture = createFixture({ createStableId: uniqueIds() });
	class HeldFile extends File {
		override async text() {
			readStarted.resolve();
			await read.promise;
			return super.text();
		}
	}
	const input = new HeldFile([timeline()], 'edit.otio');
	const released: string[] = [];
	const readId = 'c'.repeat(64);
	fixture.runtime.fileService.releaseSesxSession = async id => { released.push(id); return true; };
	if (desktop) registerDesktopReadCapability(input, readId);
	const opening = createNativeProjectService(fixture.runtime).openInterchange(input);
	const outcome = opening.then(() => null, (error: unknown) => error);
	try {
		await Promise.race([readStarted.promise, outcome.then(() => assert.fail('The timeline read was never started.'))]);
		assert.equal(fixture.state.importing, true);
		fixture.lifetime.cancelScope(EDITOR_PROJECT_TASK_SCOPE);
		fixture.replaceProject('other-cut');
		assert.equal(await remainsPending(outcome), desktop);
		assert.deepEqual(released, [], 'an active desktop read keeps its media session');
		if (!desktop) assert.equal(fixture.state.importing, false);
	} finally {
		read.resolve();
		await outcome;
	}
	assert.ok((await outcome) instanceof Error);
	assert.deepEqual(fixture.switched, []);
	assert.equal(fixture.state.importing, false);
	assert.deepEqual(released, desktop ? [readId] : []);
});

test('selected companion audio is committed before project activation', async () => {
	const writes: number[] = [];
	const fixture = createFixture({ createStableId: uniqueIds() });
	fixture.runtime.store.beginSourceWrite = async () => ({
		write: async channels => { writes.push(channels[0].length); },
		commit: async () => { writes.push(-1); }, abort: async () => undefined,
	});
	const result = await createNativeProjectService(fixture.runtime).openInterchange(timeline(), { mediaFiles: [companion()] });
	assert.ok(result); assert.equal(writes.at(-1), -1);
	assert.equal(writes.filter(frames => frames > 0).reduce((sum, frames) => sum + frames, 0), 48_000);
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
	assert.equal(result.project.sources[0].name, 'voice.wav');
	assert.doesNotThrow(() => validateCurrentAudioEditorProject(result.project));
});

void test('opening a timeline with many selected recordings reads their names once for matching', async context => {
	const frames = 1_920;
	const fixture = createFixture({ createStableId: uniqueIds() });
	let nameReads = 0;
	class SelectedFile extends File {
		override get name() { nameReads += 1; return super.name; }
	}
	const bytes = encodeWav([new Float32Array(frames).fill(0.25)], { sampleRate: 48_000, float: true }) as Uint8Array<ArrayBuffer>;
	const names = Array.from({ length: 128 }, (_, index) => `Take ${index + 1}.wav`);
	const files = names.map(name => new SelectedFile([bytes], name));
	const sources = names.map((name, index) => ({ id: `source-${index}`, kind: 'audio' as const, name, storageKey: name,
		frameCount: frames, sampleRate: 48_000, channelCount: 1 }));
	const clips = sources.map((source, index) => ({ id: `clip-${index}`, kind: 'audio' as const, sourceId: source.id,
		title: source.name, timelineStartFrame: index * frames, durationFrames: frames, sourceStartFrame: 0 }));
	const { text } = createOtioExport({ sequenceRate: { num: 25, den: 1 }, project: {
		id: 'dialogue', title: 'Dialogue edit', sampleRate: 48_000, sources, clips,
		tracks: [{ id: 'dialogue-track', type: 'audio', name: 'Dialogue', clipIds: clips.map(clip => clip.id) }],
	} });
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([text], 'dialogue.otio'), {
		mediaFiles: files.slice().reverse(),
	});
	assert.ok(result);
	assert.equal(result.project.clips.length, clips.length);
	assert.deepEqual(result.project.sources.map(source => source.name), names);
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
	assert.deepEqual(result.companionFiles, files);
	context.diagnostic(`${nameReads} selected-file name reads for ${files.length} timeline sources`);
	assert.ok(nameReads <= 3 * files.length, `companion matching did ${nameReads} file name reads`);
});

test('failed activation rolls back staged media and retains the active project', async () => {
	const deleted: string[] = [];
	const fixture = createFixture({ createStableId: uniqueIds(), switchProject: async () => { throw new Error('activation failed'); } });
	fixture.runtime.store.deleteSource = async id => { deleted.push(id); };
	await assert.rejects(createNativeProjectService(fixture.runtime).openInterchange(timeline(), { mediaFiles: [companion()] }), /activation failed/u);
	assert.equal(deleted.length, 1);
	assert.equal(fixture.state.importing, false);
});

test('managed-key OTIO exports rebind selected original filenames without duplicate source media', async () => {
	const fixture = createFixture({ createStableId: uniqueIds() });
	const result = await createNativeProjectService(fixture.runtime).openInterchange(timeline('private-storage-source-id'), { mediaFiles: [companion()] });
	assert.ok(result); assert.equal(result.project.sources.length, 1);
	assert.equal(result.project.sources[0].name, 'voice.wav');
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
});

test('duplicate companion filenames retain an offline reference instead of choosing arbitrary audio', async () => {
	const fixture = createFixture({ createStableId: uniqueIds() });
	const result = await createNativeProjectService(fixture.runtime).openInterchange(timeline(), { mediaFiles: [companion(), companion()] });
	assert.ok(result); assert.ok(result.report.items.some(item => item.disposition === 'missing'));
});

const incompleteSessions = {
	hindenburg: {
		makeFile: () => new File([hindenburgSession().replace('</Track>', [
			'<Region Ref="9" Name="First missing cut" Start="2" Offset="1.25" Length="0.5"/>',
			'<Region Ref="9" Name="Second missing cut" Start="3" Offset="2" Length="0.25"/></Track>',
		].join(''))], 'incomplete.nhsx'),
		placeholderName: 'Missing Hindenburg source 9',
		expected: [[96_000, 60_000, 24_000], [144_000, 96_000, 12_000]],
		declaredCompanion: true,
	},
	soundcraft: {
		makeFile: () => {
			const session = soundcraftSession();
			const clips = session.tracks[0].playlists[1].clips;
			const clip = clips[0];
			clips.push(
				{ ...clip, id: 41, name: 'First missing cut', start: 96_000, content: { Audio: { source: 9, offset: 60_000 } } },
				{ ...clip, id: 42, name: 'Second missing cut', start: 144_000, length: 12_000, content: { Audio: { source: 9, offset: 96_000 } } },
			);
			return new File([JSON.stringify(session)], 'incomplete.scraft');
		},
		placeholderName: 'Missing SoundCraft source 9',
		expected: [[96_000, 60_000, 24_000], [144_000, 96_000, 12_000]],
		declaredCompanion: true,
	},
	protools: {
		makeFile: () => new File([Uint8Array.from(proToolsFixture({ sourceIndex: 9 }))], 'incomplete.ptx'),
		placeholderName: 'Missing Pro Tools source 9',
		expected: [[24_000, 12_000, 24_000]],
		declaredCompanion: false,
	},
};

for (const [format, setup] of Object.entries(incompleteSessions)) test(`${format} keeps cuts with missing source records offline without matching their labels`, async () => {
	const input = setup.makeFile(), readId = 'c'.repeat(64);
	registerDesktopReadCapability(input, readId);
	const fixture = createFixture({ createStableId: uniqueIds() });
	fixture.runtime.fileService.resolveSesxMedia = async () => assert.fail('A missing source record cannot identify a file to look up.');
	fixture.runtime.fileService.withReadDescriptors = async () => assert.fail('A missing source record cannot authorize a read.');
	const released: string[] = [];
	fixture.runtime.fileService.releaseSesxSession = async id => { released.push(id); return true; };
	const result = await createNativeProjectService(fixture.runtime).openInterchange(input, {
		mediaFiles: [companion(setup.placeholderName), companion()],
	});
	assert.ok(result);
	assert.deepEqual(result.companionFiles.map(file => file.name), setup.declaredCompanion ? ['voice.wav'] : []);
	assert.deepEqual(released, [readId]);
	assert.doesNotThrow(() => validateCurrentAudioEditorProject(result.project));
	const offline = result.project.sources.find(source => source.name === setup.placeholderName);
	assert.ok(offline?.kind === 'audio');
	assert.equal(offline.frameCount, setup.declaredCompanion ? 108_000 : 36_000);
	const offlineClips = result.project.clips.filter(clip => clip.sourceId === offline.id);
	assert.deepEqual(offlineClips.map(clip => {
		assert.ok('timelineStartFrame' in clip && 'sourceStartFrame' in clip && 'durationFrames' in clip);
		return [clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames];
	}), setup.expected);
	assert.equal(result.project.clips.length, setup.expected.length + (setup.declaredCompanion ? 1 : 0));
	const warnings = result.report.items.filter(item => item.code === `${format}.media-missing`);
	assert.equal(warnings.length, 1);
	assert.equal(warnings[0]?.severity, 'warning');
	assert.equal(warnings[0]?.data.missingSourceRecord, true);
});

test('an exact interchange media companion takes precedence over a legacy alias', async () => {
	const fixture = createFixture({ createStableId: uniqueIds() });
	const result = await createNativeProjectService(fixture.runtime).openInterchange(timeline('media/original.wav'), {
		mediaFiles: [companion(), companion('original.wav')],
	});
	assert.ok(result);
	assert.deepEqual(result.companionFiles.map(file => file.name), ['original.wav']);
	assert.equal(result.project.sources[0]?.name, 'original.wav');
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
});

test('a corrupt exact OTIO companion gives way to a valid authored alias', async () => {
	const fixture = createFixture({ createStableId: uniqueIds() });
	const corrupt = new File(['RIFF'], 'original.wav'), alias = companion();
	const result = await createNativeProjectService(fixture.runtime).openInterchange(timeline('media/original.wav'), {
		mediaFiles: [corrupt, alias],
	});
	assert.ok(result);
	assert.deepEqual(result.companionFiles, [corrupt, alias]);
	assert.equal(result.project.sources[0]?.name, alias.name);
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
});

test('an empty exact OTIO companion gives way to a valid authored alias before decoder admission', async () => {
	const preparedSizes: number[] = [];
	const fixture = createFixture({ createStableId: uniqueIds(), prepareDawprojectAudio(blob, _name, signal) {
		preparedSizes.push(blob.size);
		return prepareStreamedAudioImport(blob, { signal });
	} });
	const empty = new File([], 'original.wav'), alias = companion();
	const result = await createNativeProjectService(fixture.runtime).openInterchange(timeline('media/original.wav'), {
		mediaFiles: [empty, alias],
	});
	assert.ok(result);
	assert.deepEqual(preparedSizes, []);
	assert.deepEqual(result.companionFiles, [empty, alias]);
	assert.equal(result.project.sources[0]?.name, alias.name);
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
});

test('a corrupt OTIO companion found beside the session gives way to a copy in the chosen folder', async () => {
	const input = timeline(), readId = 'c'.repeat(64);
	registerDesktopReadCapability(input, readId);
	const fixture = createFixture({ createStableId: uniqueIds() });
	const corrupt = new File(['RIFF'], 'voice.wav'), good = companion();
	const inspected: string[] = [], released: string[] = [];
	fixture.runtime.fileService.resolveSesxMedia = async request => {
		assert.equal(request.sessionReadId, readId);
		assert.equal(request.relativePath, 'voice.wav');
		const inFolder = request.mediaRootId === 'approved-folder';
		assert.equal(Boolean(request.selectedMediaRootOnly), inFolder);
		const id = inFolder ? 'folder-copy' : 'beside-session';
		return { status: 'found', descriptor: { id, name: good.name, url: 'https://example.test/owned-read',
			readProfile: 'linked-audio-range-v1', mimeType: 'audio/wav', size: inFolder ? good.size : corrupt.size, lastModified: 0 } };
	};
	fixture.runtime.fileService.withReadDescriptors = async (descriptors, _options, consume) => {
		const id = descriptors[0].id;
		inspected.push(id);
		try { return await consume([id === 'folder-copy' ? good : corrupt]); }
		finally { released.push(id); }
	};
	fixture.runtime.fileService.chooseSesxMediaFolder = async () => {
		assert.deepEqual(released, ['beside-session']);
		return { status: 'selected', mediaRootId: 'approved-folder' };
	};
	fixture.runtime.fileService.releaseSesxSession = async id => { released.push(id); return true; };
	const result = await createNativeProjectService(fixture.runtime).openInterchange(input);
	assert.ok(result);
	assert.deepEqual(inspected, ['beside-session', 'folder-copy']);
	assert.deepEqual(released, [...inspected, readId]);
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
});

test('interchange storage refusal still stops the import before inspecting an alias', async () => {
	const error = new RangeError('storage refused');
	const fixture = createFixture({ createStableId: uniqueIds(), preflightStorage: async () => { throw error; } });
	class UnusedAlias extends File {
		override slice(): Blob { return assert.fail('Storage refused before the alias decoder.'); }
	}
	await assert.rejects(createNativeProjectService(fixture.runtime).openInterchange(timeline('media/original.wav'), {
		mediaFiles: [companion('original.wav'), new UnusedAlias([], 'voice.wav')],
	}), received => received === error);
	assert.deepEqual(fixture.switched, []);
	assert.equal(fixture.state.importing, false);
});

test('declining audio preparation stops companion resolution before trying a valid alias', async () => {
	const fixture = createFixture({ createStableId: uniqueIds(), async prepareDawprojectAudio(blob, _name, signal) {
		await confirmFileSizeWarning(blob.size, 1, 'Compressed audio import', { signal, confirmFileSizeWarning: async () => false });
		return assert.fail('Declined audio preparation must stop before decoding.');
	} });
	await assert.rejects(createNativeProjectService(fixture.runtime).openInterchange(timeline('media/original.wav'), {
		mediaFiles: [new File(['RIFF'], 'original.wav'), companion()],
	}), { name: 'AbortError' });
	assert.deepEqual(fixture.switched, []);
	assert.equal(fixture.state.importing, false);
});

test('a generated OMF source name cannot identify a selected companion or authorize a desktop lookup', async () => {
	const input = omfWithoutLocator(''), readId = 'c'.repeat(64);
	registerDesktopReadCapability(input, readId);
	const fixture = createFixture({ createStableId: uniqueIds() });
	fixture.runtime.fileService.resolveSesxMedia = async () => assert.fail('A generated name cannot identify a file to look up.');
	fixture.runtime.fileService.withReadDescriptors = async () => assert.fail('A generated name cannot authorize a read.');
	const released: string[] = [];
	fixture.runtime.fileService.releaseSesxSession = async id => { released.push(id); return true; };
	const result = await createNativeProjectService(fixture.runtime).openInterchange(input, { mediaFiles: [companion('Audio.wav')] });
	assert.ok(result);
	assert.deepEqual(result.companionFiles, []);
	assert.deepEqual(released, [readId]);
	const source = result.project.sources[0], clip = result.project.clips[0];
	assert.equal(source.name, 'Audio.wav');
	assert.equal(clip.sourceId, source.id);
	assert.ok('timelineStartFrame' in clip && 'sourceStartFrame' in clip && 'durationFrames' in clip);
	assert.deepEqual([clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames], [0, 12_000, 24_000]);
	const missing = result.report.items.filter(item => item.code === 'omf.media-missing');
	assert.equal(missing.length, 1);
	assert.deepEqual([missing[0]?.severity, missing[0]?.scope.id, missing[0]?.data.path], ['warning', source.id, '']);
	assert.match(missing[0]?.message ?? '', /assigned a source in the editor/u);
});

test('a nameless OTIO MissingReference cannot associate a file using the clip title', async () => {
	const input = pathlessOtio({ OTIO_SCHEMA: 'MissingReference.1' }), readId = 'c'.repeat(64);
	registerDesktopReadCapability(input, readId);
	const fixture = createFixture({ createStableId: uniqueIds() });
	fixture.runtime.fileService.resolveSesxMedia = async () => assert.fail('A clip title cannot identify a file to look up.');
	fixture.runtime.fileService.withReadDescriptors = async () => assert.fail('A clip title cannot authorize a read.');
	const released: string[] = [];
	fixture.runtime.fileService.releaseSesxSession = async id => { released.push(id); return true; };
	const result = await createNativeProjectService(fixture.runtime).openInterchange(input, { mediaFiles: [companion('Voice.wav')] });
	assert.ok(result);
	assert.deepEqual(result.companionFiles, []);
	assert.deepEqual(released, [readId]);
	const source = result.project.sources[0], clip = result.project.clips[0];
	assert.equal(source.name, 'Voice.wav');
	assert.equal(clip.sourceId, source.id);
	assert.ok('timelineStartFrame' in clip && 'sourceStartFrame' in clip && 'durationFrames' in clip);
	assert.deepEqual([clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames], [0, 12_000, 24_000]);
	const missing = result.report.items.find(item => item.code === 'otio.media-missing');
	assert.equal(missing?.severity, 'warning');
	assert.equal(missing.scope.id, source.id);
	assert.equal(missing.data.noAuthoredLocator, true);
});

for (const mediaReference of [
	{ OTIO_SCHEMA: 'MissingReference.1', name: 'recording.wav' },
	{ OTIO_SCHEMA: 'MissingReference.1', metadata: { 'media.kw.soundscaper': { sourceName: 'recording.wav' } } },
]) test(`an OTIO companion matches its authored ${'name' in mediaReference ? 'reference' : 'metadata'} name when no URL is present`, async () => {
	const fixture = createFixture({ createStableId: uniqueIds() });
	const authored = companion('recording.wav');
	const result = await createNativeProjectService(fixture.runtime).openInterchange(pathlessOtio(mediaReference), {
		mediaFiles: [companion('Voice.wav'), authored],
	});
	assert.ok(result);
	assert.deepEqual(result.companionFiles, [authored]);
	assert.equal(result.project.sources[0]?.name, authored.name);
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
});

test('OMF retains an offline cut with one source warning when embedded audio cannot be decoded and has no locator', async () => {
	const fixture = createFixture({ createStableId: uniqueIds() });
	const result = await createNativeProjectService(fixture.runtime).openInterchange(omfWithoutLocator('', Uint8Array.of(82, 73, 70, 70)), {
		mediaFiles: [companion('Audio.wav')],
	});
	assert.ok(result);
	assert.equal(result.project.clips.length, 1);
	assert.deepEqual(result.companionFiles, []);
	const missing = result.report.items.filter(item => item.code === 'omf.media-missing');
	assert.equal(missing.length, 1);
	assert.equal(missing[0]?.severity, 'warning');
	assert.match(missing[0]?.message ?? '', /embedded audio could not be imported/iu);
	assert.match(missing[0]?.message ?? '', /assigned a source in the editor/u);
});

test('a selected OMF companion can still match the authored source name when its locator is absent', async () => {
	const fixture = createFixture({ createStableId: uniqueIds() });
	const named = companion();
	const result = await createNativeProjectService(fixture.runtime).openInterchange(omfWithoutLocator(named.name), { mediaFiles: [named] });
	assert.ok(result);
	assert.deepEqual(result.companionFiles, [named]);
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
});

test('the active product constructs imported options in its own project family', async () => {
	const fixture = createFixture({ createStableId: uniqueIds(),
		createImportedProject: options => createFramescaperProject(FRAMESCAPER_PROJECT_RUNTIME_PROFILE, options as never),
		loadProject: () => assert.fail('source-derived import must not reinterpret a legacy persisted project'),
	});
	const result = await createNativeProjectService(fixture.runtime).openInterchange(timeline());
	assert.ok(result); assert.equal(result.project.schemaFamily, 'framescaper');
	assert.equal(result.project.schemaVersion, 1); assert.equal(result.project.clips.length, 1);
});
