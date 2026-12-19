/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { createOtioExport } from '../src/common/editor/otio-export.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { createFramescaperProject } from '../src/framescaper/editor-project.ts';
import { FRAMESCAPER_PROJECT_RUNTIME_PROFILE } from '../src/framescaper/editor-project-runtime-profile.ts';
import { registerDesktopReadCapability } from '../src/common/editor/desktop-read-capability-registry.ts';
import { EDITOR_PROJECT_TASK_SCOPE } from '../src/common/editor/controller/shared/lifecycle.ts';
import { deferred, remainsPending } from './helpers/async-test-control.ts';
import { hindenburgSession } from './helpers/hindenburg-import-fixture.ts';
import { soundcraftSession } from './helpers/native-daw-import-fixtures.ts';
import { proToolsFixture } from './helpers/protools-import-fixture.ts';

function timeline(storageKey = 'voice.wav'): File {
	const { text } = createOtioExport({ sequenceRate: { num: 25, den: 1 }, project: {
		id: 'fixture', title: 'Imported edit', sampleRate: 48_000,
		sources: [{ id: 'src', kind: 'audio', name: 'voice.wav', storageKey, frameCount: 48_000, sampleRate: 48_000, channelCount: 1 }],
		tracks: [{ id: 'track', type: 'audio', name: 'Voice', clipIds: ['clip'] }],
		clips: [{ id: 'clip', kind: 'audio', sourceId: 'src', title: 'Phrase', timelineStartFrame: 24_000, durationFrames: 24_000, sourceStartFrame: 12_000 }],
	} });
	return new File([text], 'edit.otio');
}
function companion(name = 'voice.wav'): File {
	return new File([encodeWav([new Float32Array(48_000).fill(0.25)], { sampleRate: 48_000, float: true }) as Uint8Array<ArrayBuffer>], name);
}
function uniqueIds() { let id = 0; return (prefix: string) => `${prefix}-${++id}`; }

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
		write: async channels => { writes.push(channels[0]!.length); },
		commit: async () => { writes.push(-1); }, abort: async () => undefined,
	});
	const result = await createNativeProjectService(fixture.runtime).openInterchange(timeline(), { mediaFiles: [companion()] });
	assert.ok(result); assert.equal(writes.at(-1), -1);
	assert.equal(writes.filter(frames => frames > 0).reduce((sum, frames) => sum + frames, 0), 48_000);
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
	assert.equal(result.project.sources[0]!.name, 'voice.wav');
	assert.doesNotThrow(() => validateCurrentAudioEditorProject(result.project));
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
	assert.equal(result.project.sources[0]!.name, 'voice.wav');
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
			const clips = session.tracks[0]!.playlists[1]!.clips;
			const clip = clips[0]!;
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

test('the active product constructs imported options in its own project family', async () => {
	const fixture = createFixture({ createStableId: uniqueIds(),
		createImportedProject: options => createFramescaperProject(FRAMESCAPER_PROJECT_RUNTIME_PROFILE, options as never),
		loadProject: () => assert.fail('source-derived import must not reinterpret a legacy persisted project'),
	});
	const result = await createNativeProjectService(fixture.runtime).openInterchange(timeline());
	assert.ok(result); assert.equal(result.project.schemaFamily, 'framescaper');
	assert.equal(result.project.schemaVersion, 1); assert.equal(result.project.clips.length, 1);
});
