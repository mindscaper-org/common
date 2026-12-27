/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createFramescaperProject } from '../src/framescaper/editor-project.ts';
import { createTakeCompService } from '../src/common/editor/controller/track-audio/internal/take-comp/take-comp-service.ts';
import { createTakeCompFlattenService } from '../src/common/editor/controller/track-audio/internal/take-comp/take-comp-flatten-service.ts';
import { EditorControllerLifetime } from '../src/common/editor/controller/shared/lifecycle.ts';
import { createAudioSource, createAudioTrack, createVideoTrack } from '../src/common/editor/project-media-factory.ts';
import { createImportedSourceProvenance, type SourceProvenanceV1 } from '../src/common/editor/source-provenance.ts';
import { applyFramescaperProjectCommand } from '../src/framescaper/editor-project-commands.ts';
import { createFramescaperBaselineImageFixture } from './helpers/framescaper-baseline-image-fixture.ts';
import { FRAMESCAPER_PROJECT_RUNTIME_PROFILE as PROFILE } from '../src/framescaper/editor-project-runtime-profile.ts';
import type { TakeCompProject } from '../src/common/editor/controller/track-audio/internal/take-comp/take-comp-project.ts';
import type { TakeCompCompositionDependencies } from '../src/common/editor/controller/track-audio/internal/take-comp/take-comp-composition.ts';
import type { TakeCompPreviewDependencies } from '../src/common/editor/controller/track-audio/internal/take-comp/take-comp-preview-service.ts';
import type { TakeCompFlattenServiceDependencies } from '../src/common/editor/controller/track-audio/internal/take-comp/take-comp-flatten-service.ts';

test('take-comp owners accept the actual Framescaper document without changing its schema', () => {
	const project = createFramescaperProject();
	const provider = { getProject: () => project } satisfies
		Pick<TakeCompCompositionDependencies, 'getProject'> &
		Pick<TakeCompPreviewDependencies, 'getProject'>;
	let commits = 0;
	const service = createTakeCompService({
		...provider,
		lifetime: { assertActive() {} },
		editingBlocked: () => false,
		commit: () => { commits += 1; },
	});
	assert.throws(() => service.removeGroup('missing'), /Unknown take group/);
	assert.equal(provider.getProject(), project);
	assert.equal(project.schemaVersion, 1);
	assert.equal(commits, 0);
});

test('a real mixed media document flattens only attributed PCM and preserves image custody', async context => {
	const project = mixedProject();
	const image = project.sources.find(({ kind }) => kind === 'image');
	assert.ok(image && image.schemaVersion === 1);
	const fixture = flattenFixture(project);
	const get = Map.prototype.get;
	let renderTakeLookups = 0;
	context.mock.method(Map.prototype, 'get', function (this: Map<unknown, unknown>, id: unknown) {
		if (id === 'take' && new Error().stack?.includes('flattenRenderProject')) renderTakeLookups++;
		return get.call(this, id);
	});
	const result = await fixture.owner.flatten('take-group');
	assert.deepEqual(fixture.renderedSourceIds, ['take-source']);
	assert.equal(renderTakeLookups, 2);
	assert.deepEqual(fixture.renderedClipSpans, [[0, 1, 0], [2, 2, 2]]);
	assert.deepEqual(fixture.provenance()?.contributions.map(({ id }) => id), ['audio-attribution']);
	assert.equal(fixture.provenance()?.classification, 'derived');
	assert.equal(fixture.persistCount(), 1);
	assert.deepEqual(fixture.project().sources.find(({ id }) => id === image.id), image);
	assert.deepEqual(fixture.project().takeGroups, []);
	assert.equal(fixture.project().sources.some(({ id }) => id === result.publication.source.id), true);
	assert.equal(fixture.commitCount(), 1);
});

test('take flatten checks project ownership when its deferred renderer loads', async () => {
	const fixture = flattenFixture(mixedProject());
	const result = fixture.owner.flatten('take-group');
	fixture.expireProject();

	await assert.rejects(result, /project changed/u);
	assert.deepEqual(fixture.renderedSourceIds, []);
	assert.equal(fixture.persistCount(), 0);
	assert.equal(fixture.commitCount(), 0);
});

test('take flatten rolls back persisted audio if ownership expires before publication', async () => {
	const fixture = flattenFixture(mixedProject(), { expireAfterRender: true });

	await assert.rejects(fixture.owner.flatten('take-group'), /project changed/u);
	assert.equal(fixture.persistCount(), 1);
	assert.equal(fixture.rollbackCount(), 1);
	assert.equal(fixture.commitCount(), 0);
});

test('a failed take flatten success notification keeps the committed audio', async () => {
	const error = new Error('Status sink failed.');
	const fixture = flattenFixture(mixedProject(), {
		setStatus(_message, state) {
			if (state === 'success') throw error;
		},
	});

	await assert.rejects(fixture.owner.flatten('take-group'), error);
	assert.equal(fixture.commitCount(), 1);
	assert.equal(fixture.rollbackCount(), 0);
	assert.ok(fixture.project().sources.some(({ id }) => id === 'flat-source'));
});

test('take flatten retains adopted PCM when commit throws after installing the edit', async () => {
	const error = new Error('Project notification failed.');
	const fixture = flattenFixture(mixedProject(), { afterCommit: () => { throw error; } });

	await assert.rejects(fixture.owner.flatten('take-group'), error);
	assert.equal(fixture.commitCount(), 1);
	assert.equal(fixture.rollbackCount(), 0);
	assert.ok(fixture.project().sources.some(({ id }) => id === 'flat-source'));
	assert.deepEqual(fixture.project().takeGroups, []);
});

test('flatten prepares the writable take graph once before rendering', async () => {
	let projectReads = 0;
	let readsAtRender = 0;
	const fixture = flattenFixture(mixedProject(), {
		observeProject(current) { projectReads++; return current; },
		onRender() { readsAtRender = projectReads; },
	});

	await assert.rejects(fixture.owner.flatten('missing-group'), /Unknown take group/u);
	assert.equal(fixture.createdIdCount(), 0);
	projectReads = 0;
	await fixture.owner.flatten('take-group');
	assert.equal(readsAtRender, 1);
	assert.equal(fixture.commitCount(), 1);
});

test('take flatten preserves the primary error when staged audio cleanup also fails', async () => {
	const cleanupError = new Error('Could not delete the output.');
	for (const expiry of [{ expireAfterRender: true }, { expireOnPersist: true }]) {
		const fixture = flattenFixture(mixedProject(), { ...expiry, rollbackError: cleanupError });
		await assert.rejects(fixture.owner.flatten('take-group'), (error: unknown) => {
			assert.ok(error instanceof AggregateError);
			const [cause, cleanup]: unknown[] = error.errors;
			assert.ok(cause instanceof RangeError);
			assert.match(cause.message, /project changed/u);
			assert.equal(error.cause, cause);
			assert.equal(cleanup, cleanupError);
			return true;
		});
		assert.equal(fixture.rollbackCount(), 1);
		assert.equal(fixture.commitCount(), 0);
	}
});

test('take flatten selects original PCM once for preparation and attribution', async () => {
	let sourceSearches = 0;
	const project = mixedProject();
	const sources = new Proxy(project.sources, {
		get(target, key, receiver) {
			if (key === 'find') sourceSearches++;
			return Reflect.get(target, key, receiver) as unknown;
		},
	});
	const fixture = flattenFixture(project, { observeProject: current => ({ ...current, sources }) });

	await fixture.owner.flatten('take-group');
	assert.equal(sourceSearches, 0);
	assert.deepEqual(fixture.renderedSourceIds, ['take-source']);
	assert.deepEqual(fixture.provenance()?.contributions.map(({ id }) => id), ['audio-attribution']);
});

function mixedProject() {
	const image = createFramescaperBaselineImageFixture({ imageOnly: true });
	const audio = createAudioSource({ id: 'take-source', storageKey: 'take-source', name: 'Recorded take',
		mimeType: 'audio/wav', frameCount: 4, channelCount: 1, sampleRate: 48_000,
		provenance: createImportedSourceProvenance({ id: 'audio-attribution',
			origin: { kind: 'local-file', originalFileName: 'take.wav', mimeType: 'audio/wav' } }) });
	const project = createFramescaperProject(PROFILE, { id: 'mixed-project', sampleRate: 48_000,
		sources: [audio], clips: [],
		tracks: [createVideoTrack({ id: 'video-track', clipIds: [] }),
			createAudioTrack({ id: 'take-track', name: 'Take', clipIds: [] })],
		sequences: [{ id: 'main-sequence', rate: { num: 10, den: 1 }, trackIds: ['video-track', 'take-track'] }],
		primarySequenceId: 'main-sequence',
		takeGroups: [{ id: 'take-group', sequenceId: 'main-sequence', trackId: 'take-track',
			startSample: 0, endSample: 4, laneOrder: ['lane'], lanes: [{ id: 'lane' }],
			takes: [{ id: 'take', laneId: 'lane', sourceId: audio.id, startSample: 0, endSample: 4, sourceStartSample: 0 }],
			compRegions: [
				{ id: 'region-a', takeId: 'take', startSample: 0, endSample: 1 },
				{ id: 'region-b', takeId: 'take', startSample: 2, endSample: 4 },
			] }],
	});
	return applyFramescaperProjectCommand(PROFILE, project, { type: 'batch', commands: [
		{ type: 'image-source/set', sourceId: image.source.id, expectedSource: null, source: image.source },
		{ type: 'image-clip/set', clipId: image.clip.id, expectedClip: null, expectedPlacement: null,
			clip: image.clip, placement: { scope: 'timeline', trackId: 'video-track' } },
	] });
}

function flattenFixture(initial: TakeCompProject, options: {
	expireAfterRender?: boolean;
	expireOnPersist?: boolean;
	rollbackError?: Error;
	setStatus?: TakeCompFlattenServiceDependencies['setStatus'];
	afterCommit?(): void;
	onRender?(): void;
	observeProject?(current: TakeCompProject): TakeCompProject;
} = {}) {
	let current = initial, commits = 0, persists = 0, rollbacks = 0;
	let projectCurrent = true;
	let expireAfterRender = options.expireAfterRender;
	let provenance: SourceProvenanceV1 | undefined;
	const renderedSourceIds: string[] = [];
	const renderedClipSpans: number[][] = [];
	const lifetime = new EditorControllerLifetime();
	const provider = { getProject: () => options.observeProject?.(current) ?? current, lifetime, editingBlocked: () => false,
		commit(command: Parameters<typeof applyFramescaperProjectCommand>[2], _selection?: unknown,
			behavior?: { onCommitted?: () => void }) {
			current = applyFramescaperProjectCommand(PROFILE, current, command);
			commits += 1;
			behavior?.onCommitted?.();
			options.afterCommit?.();
			return current;
		} };
	const service = createTakeCompService(provider);
	let nextId = 0;
	const owner = createTakeCompFlattenService({ ...provider, service,
		setStatus: options.setStatus,
		sourceBuffers: new Map(), sourceChunkProviders: new Map(),
		captureProject: () => ({ generation: 1, projectId: 'mixed-project' }),
		assertProject() {
			if (!projectCurrent) throw new RangeError('The project changed.');
			if (expireAfterRender && persists === 1) {
				expireAfterRender = false;
				queueMicrotask(() => { projectCurrent = false; });
			}
		},
		createId: (prefix) => `${prefix}-${String(++nextId)}`,
		async renderSnapshot(project) {
			options.onRender?.();
			renderedSourceIds.push(...(project.sources ?? []).map(({ id }) => String(id)));
			for (const clip of project.clips ?? []) {
				renderedClipSpans.push([Number(clip.timelineStartFrame), Number(clip.durationFrames), Number(clip.sourceStartFrame)]);
			}
			return { length: 4, numberOfChannels: 1, sampleRate: 48_000, getChannelData: () => new Float32Array(4) };
		},
		derivedSources: {
			async persistRenderedMixSource(rendered, name, value) {
				persists += 1; provenance = value;
				if (options.expireOnPersist) projectCurrent = false;
				return { source: createAudioSource({ id: 'flat-source', storageKey: 'flat-source', name,
					mimeType: 'audio/wav', frameCount: rendered.length, channelCount: rendered.numberOfChannels,
					sampleRate: rendered.sampleRate, ...(value ? { provenance: value } : {}) }), buffer: rendered, channels: null };
			},
			async rollbackDerivedSources() {
				rollbacks += 1;
				if (options.rollbackError) throw options.rollbackError;
			},
		},
	});
	return { owner, renderedSourceIds, renderedClipSpans, project: () => current, provenance: () => provenance,
		persistCount: () => persists, commitCount: () => commits, rollbackCount: () => rollbacks, createdIdCount: () => nextId,
		expireProject() { projectCurrent = false; } };
}
