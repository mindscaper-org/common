/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { FORMAT_FILE_FAILURE_COPY } from '../src/common/i18n/editor-format-file-failure-copy.ts';
import { OPERATION_STATUS_COPY_BY_LOCALE } from '../src/common/i18n/operation-status-copy.js';
import { createScapeArchiveByteSource } from '../src/common/scape/archive-byte-source.ts';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { errorDiagnosticMessage } from '../src/common/editor/error-diagnostic-message.ts';
import {
	DESKTOP_READ_PROFILE_MATERIALIZED,
	DESKTOP_READ_PROFILE_SCAPE_RANGE,
	DESKTOP_READ_PROFILE_SELECTED_RANGE,
} from '../src/common/editor/desktop-read-profile.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { createOtioExport } from '../src/common/editor/otio-export.ts';
import { withDesktopProjectReadDescriptor } from '../src/common/editor/ui/workspace/desktop-project-file-routing.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { workspaceErrorMessage } from '../src/common/editor/ui/workspace/workspace-error-presentation.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const SCAPE_MIME_TYPE = 'application/vnd.soundscaper.scape+zip';

test('desktop Scape descriptors use the range scope without whole-file materialization', async () => {
	const source = createScapeArchiveByteSource({
		size: 1,
		read: () => Uint8Array.of(1),
	});
	const calls: string[] = [];
	const descriptor = Object.freeze({
		readProfile: DESKTOP_READ_PROFILE_SCAPE_RANGE,
		name: 'project.SCAPE',
		mimeType: SCAPE_MIME_TYPE,
	});
	const service = {
		async withScapeReadDescriptor(
			received: unknown,
			_request: Readonly<Record<string, never>>,
			consume: (input: typeof source) => Promise<string>,
		) {
			calls.push('range');
			assert.equal(received, descriptor);
			return consume(source);
		},
		async withReadDescriptors() {
			calls.push('materialize');
			throw new Error('Scape must not materialize');
		},
	};

	const result = await withDesktopProjectReadDescriptor(
		service,
		descriptor,
		{
			openMaterialized: async () => { throw new Error('Scape must not materialize'); },
			openScape: async (input) => {
				calls.push('consume');
				assert.equal(input, source);
				return 'opened';
			},
		},
	);
	assert.equal(result, 'opened');
	assert.deepEqual(calls, ['range', 'consume']);
});

test('desktop Audacity descriptors retain a named range-backed file through consumption', async () => {
	for (const name of ['legacy.aup3', 'exchange.AUP4']) {
		const calls: string[] = [];
		const descriptor = Object.freeze({
			readProfile: DESKTOP_READ_PROFILE_SELECTED_RANGE,
			name,
			size: 7 * 1024 ** 3,
		});
		const file = namedBlob(name);
		const service = {
			async withScapeReadDescriptor() {
				calls.push('range');
				throw new Error('Audacity must not use Scape ranges');
			},
			async withReadDescriptors(
				received: readonly unknown[],
				_request: Readonly<Record<string, never>>,
				consume: (files: readonly Blob[]) => Promise<string>,
			) {
				calls.push('range-file');
				assert.deepEqual(received, [descriptor]);
				return consume([file]);
			},
		};

		const result = await withDesktopProjectReadDescriptor(
			service,
			descriptor,
			{
				openMaterialized: async (input) => {
					calls.push('consume');
					assert.equal(input, file);
					return name;
				},
				openScape: async () => { throw new Error('Audacity must not use Scape ranges'); },
			},
		);
		assert.equal(result, name);
		assert.deepEqual(calls, ['range-file', 'consume']);
	}
});

test('a SESX media session is retired when project XML materialization fails', async () => {
	const released: string[] = [];
	const descriptor = Object.freeze({
		id: 'a'.repeat(64), readProfile: DESKTOP_READ_PROFILE_MATERIALIZED,
		name: 'session.sesx', mimeType: 'application/xml', size: 10,
	});
	const service = {
		withScapeReadDescriptor: async () => { throw new Error('unexpected range read'); },
		withReadDescriptors: async () => { throw new Error('XML read failed'); },
		releaseSesxSession: async (id: string) => { released.push(id); },
	};
	await assert.rejects(withDesktopProjectReadDescriptor(service, descriptor, {
		openMaterialized: async () => { throw new Error('unexpected consumer'); },
		openScape: async () => { throw new Error('unexpected Scape consumer'); },
	}), /XML read failed/u);
	assert.deepEqual(released, [descriptor.id]);
});

test('an oversized SESX descriptor is rejected before XML materialization and both grants are retired', async () => {
	const released: string[] = [];
	const descriptor = Object.freeze({
		id: 'a'.repeat(64), readProfile: DESKTOP_READ_PROFILE_MATERIALIZED,
		name: 'session.sesx', mimeType: 'application/xml', size: 32 * 1024 * 1024 + 1,
	});
	const service = {
		withScapeReadDescriptor: async () => { throw new Error('unexpected range read'); },
		withReadDescriptors: async () => { throw new Error('XML must not be materialized'); },
		releaseRead: async (id: string) => { released.push(`read:${id}`); },
		releaseSesxSession: async (id: string) => { released.push(`session:${id}`); },
	};
	await assert.rejects(withDesktopProjectReadDescriptor(service, descriptor, {
		openMaterialized: async () => { throw new Error('unexpected consumer'); },
		openScape: async () => { throw new Error('unexpected Scape consumer'); },
	}), /32 MiB/u);
	assert.deepEqual(released, [`read:${descriptor.id}`, `session:${descriptor.id}`]);
});

test('desktop project profile mismatches fail before fetch and release their capability', async () => {
	const released: string[] = [];
	let fetchCalls = 0;
	let consumerCalls = 0;
	const service = createAudioEditorFileService({
		bridge: { async releaseRead(id: string) { released.push(id); } },
		fetch: async () => {
			fetchCalls += 1;
			throw new Error('must not fetch');
		},
	});
	const mismatches = [
		{
			id: 'range-mismatch',
			readProfile: DESKTOP_READ_PROFILE_SCAPE_RANGE,
			url: 'soundscaper-app://bundle/_desktop/read/scape-range-v1/range-mismatch/project.scape',
			name: 'project.scape',
			size: 1,
			mimeType: 'application/zip',
		},
		{
			id: 'materialized-mismatch',
			readProfile: DESKTOP_READ_PROFILE_MATERIALIZED,
			url: 'soundscaper-app://bundle/_desktop/read/materialized-v1/materialized-mismatch/project.scape',
			name: 'project.scape',
			size: 1,
			mimeType: SCAPE_MIME_TYPE,
		},
		{
			id: 'missing-profile',
			url: 'soundscaper-app://bundle/_desktop/read/materialized-v1/missing-profile/project.aup4',
			name: 'project.aup4',
			size: 1,
			mimeType: 'application/vnd.audacity.aup4',
		},
	];

	for (const descriptor of mismatches) {
		await assert.rejects(withDesktopProjectReadDescriptor(service, descriptor, {
			openMaterialized: async () => { consumerCalls += 1; },
			openScape: async () => { consumerCalls += 1; },
		}), /profile|canonical.*Scape|Scape.*descriptor|valid desktop read descriptor/iu);
	}
	assert.equal(fetchCalls, 0);
	assert.equal(consumerCalls, 0);
	assert.deepEqual(released, ['range-mismatch', 'materialized-mismatch', 'missing-profile']);
});

const SESSION_READ_ID = 'e'.repeat(64);

for (const interruption of ['before', 'after', 'outer']) test(`File Open retains an activated interchange import interrupted ${interruption} session release`, async () => {
	const access = new Set([SESSION_READ_ID]);
	const sessionCalls: string[] = [], readCalls: string[] = [];
	const file = new File([createOtioExport({ sequenceRate: { num: 25, den: 1 }, project: {
		id: 'edit', title: 'Imported edit', sampleRate: 48_000,
		sources: [{ id: 'source', kind: 'audio', name: 'voice.wav', storageKey: 'voice.wav', frameCount: 48_000, sampleRate: 48_000, channelCount: 1 }],
		tracks: [{ id: 'track', type: 'audio', name: 'Voice', clipIds: ['clip'] }],
		clips: [{ id: 'clip', kind: 'audio', sourceId: 'source', title: 'Phrase', timelineStartFrame: 24_000, durationFrames: 24_000, sourceStartFrame: 12_000 }],
	} }).text], 'cut.otio');
	const files = createAudioEditorFileService({
		fetch: async () => new Response(file, { headers: { 'Content-Length': String(file.size) } }),
		bridge: {
			async releaseRead(id: string) { readCalls.push(id); access.delete(id); return true; },
			async releaseSesxSession(id: string) {
				sessionCalls.push(id);
				const interrupted = sessionCalls.length === (interruption === 'outer' ? 2 : 1);
				if (interrupted && interruption !== 'after') throw new Error('Release handoff interrupted');
				const retired = access.delete(id);
				if (interrupted) throw new Error('Release acknowledgment interrupted');
				return retired;
			},
		},
	});
	const fixture = createFixture({ fileService: files });
	const service = createNativeProjectService(fixture.runtime);
	const result = await withDesktopProjectReadDescriptor(files, desktopSessionDescriptor(file), {
		openMaterialized: input => service.openInterchange(input as File),
		openScape: () => assert.fail('Unexpected Scape read'),
	});
	assert.ok(result);
	assert.deepEqual(fixture.switched, [result.project.id]);
	assert.equal(fixture.runtime.state.deliveryReport, result.report);
	assert.equal(fixture.state.importing, false);
	assert.equal(fixture.statuses.at(-1)?.state, 'success');
	assert.deepEqual(sessionCalls, [SESSION_READ_ID, SESSION_READ_ID, SESSION_READ_ID]);
	assert.deepEqual(readCalls, [SESSION_READ_ID]);
	assert.equal(access.size, 0);
});

for (const name of ['bad.otio', 'bad.sesx']) test(`File Open preserves the ${name} parser error and terminal session cleanup failure`, async () => {
	const rejectedRelease = new Error('Session release stayed unavailable');
	const sessionCalls: string[] = [];
	const file = new File(['unreadable'], name);
	const files = createAudioEditorFileService({
		fetch: async () => new Response(file, { headers: { 'Content-Length': String(file.size) } }),
		bridge: {
			async releaseRead() { return true; },
			async releaseSesxSession(id: string) { sessionCalls.push(id); throw rejectedRelease; },
		},
	});
	const fixture = createFixture({ fileService: files });
	const service = createNativeProjectService(fixture.runtime);
	await assert.rejects(() => withDesktopProjectReadDescriptor(files, desktopSessionDescriptor(file), {
		openMaterialized: input => name.endsWith('.sesx') ? service.openSesx(input as File) : service.openInterchange(input as File),
		openScape: () => assert.fail('Unexpected Scape read'),
	}), (error: unknown) => {
		assert.ok(error instanceof AggregateError);
		assert.equal(error.errors[1], rejectedRelease);
		assert.ok(error.cause instanceof AggregateError);
		assert.equal(error.cause.errors[1], rejectedRelease);
		const parserMessage = name.endsWith('.sesx') ? /text data outside of root node/u : /JSON/u;
		assert.match(String(error.cause.cause), parserMessage);
		const displayed = workspaceErrorMessage(error, OPERATION_STATUS_COPY_BY_LOCALE.en);
		assert.match(displayed, parserMessage);
		assert.match(displayed, /Session release stayed unavailable/u);
		return true;
	});
	assert.deepEqual(fixture.switched, []);
	assert.equal(fixture.state.importing, false);
	assert.deepEqual(sessionCalls, createFixtureArray(4, () => SESSION_READ_ID));
});

test('File Open keeps localized SESX failure copy when its session release fails', async () => {
	const rejectedRelease = new Error('Session release stayed unavailable');
	const file = new File(['<sesx/>'], 'session.sesx');
	const files = createAudioEditorFileService({
		fetch: async () => new Response(file, { headers: { 'Content-Length': String(file.size) } }),
		bridge: {
			async releaseRead() { return true; },
			async releaseSesxSession() { throw rejectedRelease; },
		},
	});
	const controller = { ready: Promise.resolve(), actions: { project: {
		openAudacityProject: () => assert.fail('Unexpected Audacity open'),
		openDawproject: () => assert.fail('Unexpected DAWproject open'),
	} } };
	await assert.rejects(() => withDesktopProjectReadDescriptor(files, desktopSessionDescriptor(file), {
		openMaterialized: input => openWorkspaceProjectFile(controller, input as File, () => assert.fail('Unexpected Scape read')),
		openScape: () => assert.fail('Unexpected Scape read'),
	}), (error: unknown) => {
		assert.ok(error instanceof AggregateError);
		assert.equal(error.errors[1], rejectedRelease);
		assert.equal(workspaceErrorMessage(error, OPERATION_STATUS_COPY_BY_LOCALE.en), `The action failed: ${FORMAT_FILE_FAILURE_COPY.sesxUnavailable}`);
		assert.match(errorDiagnosticMessage(error, ''), /Session release stayed unavailable/u);
		return true;
	});
});

function desktopSessionDescriptor(file: File) {
	return { id: SESSION_READ_ID, readProfile: DESKTOP_READ_PROFILE_MATERIALIZED,
		name: file.name, size: file.size, mimeType: 'application/octet-stream', lastModified: 0,
		url: `soundscaper-app://bundle/_desktop/read/${DESKTOP_READ_PROFILE_MATERIALIZED}/${SESSION_READ_ID}/${file.name}` };
}

function namedBlob(name: string): Blob & Readonly<{ name: string }> {
	const blob = new Blob([name]);
	Object.defineProperty(blob, 'name', { value: name });
	return blob as Blob & Readonly<{ name: string }>;
}
