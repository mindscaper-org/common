import { usePresentationFeedback, feedbackFailure } from '../presentation-feedback.ts';
/* SPDX-License-Identifier: AGPL-3.0-only */

import { VIDEO_PROXY_ADDITIONAL_COPY } from '../../../i18n/editor-video-proxy-additional-copy.ts';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import AudioEditorDialogShell from '../AudioEditorDialogShell.tsx';
import {
	framescaperVideoProxyActionRuntimeFor,
	type FramescaperVideoProxyActionRuntime,
	type FramescaperVideoProxyOriginalRelinkCandidate,
	type FramescaperVideoProxyPreviewTrust,
	type FramescaperVideoProxyProgress,
} from '../../../../framescaper/editor-video-proxy-action-runtime.ts';
import {
	createFramescaperVideoProxyDialogModel,
	framescaperVideoProxyRelinkTargetMatches,
} from '../framescaper-video-proxy-dialog-model.ts';
import { runAwaitedAudioEditorOperation } from '../workspace/audio-editor-workspace-runner.ts';
import { WebFileLoadLimitError, withWebFileLoadLimitContext } from '../../web-file-limit-failure.ts';
import type { FramescaperVideoProxyModeRetime } from '../../../../framescaper/editor-video-proxy-use-policy-retime.ts';
import type { FramescaperSidecarFileReader } from '../framescaper-sidecar-file.ts';
import { withFramescaperVideoProxyFile } from '../framescaper-video-proxy-file.ts';
import EditorControlLabel from '../EditorControlLabel.tsx';
import { editorProjectEditSessionKey } from '../project-edit-session-key.ts';
import { selectAudioEditorEditBlock, type AudioEditorEditBlockingSnapshot } from '../../edit-blocking.ts';

interface ProxyFileService extends FramescaperSidecarFileReader {
	readonly isDesktop?: boolean;
	readonly linkedVideoOriginalsAvailable?: boolean;
	chooseFiles?(request: Readonly<{ readonly purpose: 'video'; readonly multiple: false }>):
		PromiseLike<readonly unknown[]> | readonly unknown[];
	chooseLinkedVideoOriginal?(request?: Readonly<{ readonly signal?: AbortSignal }>): PromiseLike<unknown> | unknown;
	releaseLinkedVideoOriginal?(locator: FramescaperVideoProxyOriginalRelinkCandidate['locator']): PromiseLike<boolean> | boolean;
}

interface FramescaperVideoProxyDialogProps {
	readonly controller: object;
	readonly snapshot: Readonly<{
		readonly project?: unknown;
		readonly selectedClipId?: unknown;
		readonly missingSourceIds?: unknown;
		readonly readOnly?: unknown;
		readonly blocked?: unknown;
	}>;
	readonly editingBlocked: boolean;
	readonly copy: Readonly<Record<string, string>>;
	readonly fileService: ProxyFileService;
	readonly run: (operation: () => unknown) => unknown;
	readonly onClose: () => void;
}

interface StagedOriginalRelink {
	confirm(signal: AbortSignal): Promise<'relinked' | 'confirmation-required'>;
	release(): Promise<void>;
}

export default function FramescaperVideoProxyDialog(props: FramescaperVideoProxyDialogProps) {
	const projectId = (props.snapshot.project as Readonly<{ id?: unknown }> | null)?.id;
	const projectSession = editorProjectEditSessionKey(props.controller, projectId);
	return <ProjectVideoProxyDialog key={projectSession} {...props} projectId={projectId} projectSession={projectSession} />;
}

function ProjectVideoProxyDialog({
	controller, snapshot, editingBlocked, copy, fileService, run, onClose, projectId, projectSession,
}: FramescaperVideoProxyDialogProps & Readonly<{ projectId: unknown; projectSession: string }>) {
	const runtime = framescaperVideoProxyActionRuntimeFor(controller);
	const model = useMemo(() => createFramescaperVideoProxyDialogModel({
		project: snapshot.project,
		selectedClipId: typeof snapshot.selectedClipId === 'string' ? snapshot.selectedClipId : null,
		missingSourceIds: Array.isArray(snapshot.missingSourceIds)
			? snapshot.missingSourceIds.filter((value): value is string => typeof value === 'string')
			: [],
		editingBlocked: editingBlocked || snapshot.blocked === true,
		readOnly: snapshot.readOnly === true,
	}), [editingBlocked, snapshot]);
	const [selectedSourceId, setSelectedSourceId] = useState<string | null>(model.selectedSourceId);
	const [mode, setMode] = useState<FramescaperVideoProxyModeRetime>('auto');
	const [pending, setPending] = useState<
		'generate' | 'attach' | 'regenerate' | 'detach' | 'relink' | null
	>(null);
	const [progress, setProgress] = useState<Readonly<FramescaperVideoProxyProgress> | null>(null);
	const [status, setStatus] = usePresentationFeedback(copy, VIDEO_PROXY_ADDITIONAL_COPY, 'videoProxy');
	const [error, setError] = usePresentationFeedback(copy, VIDEO_PROXY_ADDITIONAL_COPY, 'videoProxy');
	const [hasChangedRelink, setHasChangedRelink] = useState(false);
	const changedRelinkRef = useRef<StagedOriginalRelink | null>(null);
	const abortRef = useRef<AbortController | null>(null);
	const live = useRef(false);
	const existingFileRef = useRef<HTMLInputElement | null>(null);
	const modeGenerationRef = useRef(0);
	const modeMutationRef = useRef<Promise<void>>(Promise.resolve());
	const selected = model.sources.find(({ id }) => id === selectedSourceId) ?? null;
	const previewTrust = selected && runtime ? runtime.previewTrust(selected.id) : 'unverified';
	const isCurrentProjectSession = () => live.current && editorProjectEditSessionKey(controller, projectId) === projectSession;
	const assertProjectSession = () => {
		if (!isCurrentProjectSession()) {
			throw new DOMException('The active video proxy project changed.', 'AbortError');
		}
	};
	const assertProjectEditable = () => {
		assertProjectSession();
		const current = (controller as Readonly<{ getSnapshot?: () => AudioEditorEditBlockingSnapshot }>).getSnapshot?.();
		if (model.mutationsDisabled || selectAudioEditorEditBlock(current).blocked) {
			throw new DOMException('The video proxy project is not editable.', 'AbortError');
		}
	};
	const discardChangedRelink = useCallback(() => {
		const choice = changedRelinkRef.current;
		if (!choice) return;
		changedRelinkRef.current = null;
		if (live.current) setHasChangedRelink(false);
		void runAwaitedAudioEditorOperation(run, choice.release).catch((failure: unknown) => {
			if (live.current) setError(feedbackFailure(failure));
		});
	}, [run, setError]);

	useEffect(() => {
		if (!model.sources.some(({ id }) => id === selectedSourceId)) {
			setSelectedSourceId(model.selectedSourceId);
		}
	}, [model, selectedSourceId]);
	useEffect(() => {
		modeGenerationRef.current += 1;
		setMode(selectedSourceId && runtime ? runtime.mode(selectedSourceId) : 'auto');
	}, [runtime, selectedSourceId]);
	useEffect(() => discardChangedRelink, [discardChangedRelink, fileService, runtime, selectedSourceId]);
	useLayoutEffect(() => {
		live.current = true;
		return () => {
			live.current = false;
			abortRef.current?.abort();
			modeGenerationRef.current += 1;
		};
	}, []);

	const changeMode = (value: string): void => {
		const next = previewMode(value);
		setMode(next);
		if (!runtime || !selectedSourceId) return;
		const generation = ++modeGenerationRef.current;
		const sourceId = selectedSourceId;
		setStatus('');
		setError('');
		const isCurrentPreview = () => isCurrentProjectSession() && framescaperVideoProxyActionRuntimeFor(controller) === runtime;
		const mutation = modeMutationRef.current.then(() => (
			runAwaitedAudioEditorOperation(run, () => isCurrentPreview() ? runtime.setMode(sourceId, next) : undefined)
		));
		modeMutationRef.current = mutation.catch(() => undefined);
		void mutation.then(() => {
			if (modeGenerationRef.current !== generation || !isCurrentPreview()) return;
			setStatus({ key: 'videoProxyModeUpdated' });
		}, (operationError: unknown) => {
			if (modeGenerationRef.current !== generation || !isCurrentPreview()) return;
			setMode(runtime.mode(sourceId));
			setError(feedbackFailure(operationError));
		});
	};

	const perform = (
		kind: 'generate' | 'attach' | 'regenerate' | 'detach',
		operation: (signal?: AbortSignal) => Promise<void>,
	): void => {
		const abort = kind === 'detach' ? null : new AbortController();
		abortRef.current = abort;
		setPending(kind);
		setProgress(null);
		setStatus('');
		setError('');
		void runAwaitedAudioEditorOperation(run, () => {
			throwIfAborted(abort?.signal);
			assertProjectEditable();
			return operation(abort?.signal);
		}).then(() => {
			setStatus(kind === 'detach'
				? { key: 'videoProxyDetached' }
				: kind === 'attach'
					? { key: 'videoProxyExistingAttached' }
					: { key: 'videoProxyGenerated' });
		}, (operationError: unknown) => {
			if (isProxyCancellation(operationError)) {
				setStatus({ key: 'videoProxyCancelled' });
				return;
			}
			if (kind === 'attach' && operationError instanceof WebFileLoadLimitError) return;
			setError(feedbackFailure(operationError));
		}).finally(() => {
			if (abortRef.current === abort) abortRef.current = null;
			setPending(null);
			setProgress(null);
		});
	};
	const generate = (regenerate: boolean): void => {
		if (!runtime || !selectedSourceId) return;
		perform(regenerate ? 'regenerate' : 'generate', (signal) => runtime[
			regenerate ? 'regenerate' : 'generate'
		](selectedSourceId, {
			...(signal ? { signal } : {}),
			onProgress: (next) => { setProgress(next); },
		}));
	};
	const detach = (): void => {
		if (!runtime || !selectedSourceId) return;
		perform('detach', () => runtime.detach(selectedSourceId));
	};
	const attachCandidate = (candidate: Blob): void => {
		if (!runtime || !selectedSourceId) return;
		perform('attach', (signal) => withWebFileLoadLimitContext(() => runtime.attachExisting(selectedSourceId, candidate, {
			...(signal ? { signal } : {}),
			onProgress: (next) => { setProgress(next); },
		})));
	};
	const chooseExisting = (): void => {
		if (!runtime || !selectedSourceId) return;
		if (fileService.isDesktop) {
			if (typeof fileService.chooseFiles !== 'function'
				|| !(typeof fileService.withReadDescriptors === 'function'
					|| typeof fileService.openReadDescriptor === 'function')) return;
			perform('attach', async (signal) => {
				const descriptors = await fileService.chooseFiles!({ purpose: 'video', multiple: false });
				throwIfAborted(signal);
				assertProjectEditable();
				const descriptor = descriptors[0];
				if (descriptor === undefined) throw new DOMException('Proxy selection cancelled.', 'AbortError');
				await withFramescaperVideoProxyFile(fileService, descriptor, signal, async (candidate) => {
					throwIfAborted(signal);
					assertProjectEditable();
					await runtime.attachExisting(selectedSourceId, candidate, {
						...(signal ? { signal } : {}),
						onProgress: (next) => { setProgress(next); },
					});
				});
			});
			return;
		}
		existingFileRef.current?.click();
	};
	const chooseOriginal = (): void => {
		const clipId = selected?.projectBinClipId;
		if (!runtime || !selectedSourceId || !clipId || typeof fileService.chooseLinkedVideoOriginal !== 'function') return;
		const assertTarget = () => {
			assertProjectEditable();
			const currentProject = 'project' in controller ? controller.project : snapshot.project;
			if (framescaperVideoProxyActionRuntimeFor(controller) !== runtime
				|| !framescaperVideoProxyRelinkTargetMatches(snapshot.project, currentProject, selectedSourceId, clipId)) {
				throw new DOMException('The selected video proxy original changed.', 'AbortError');
			}
		};
		const abort = new AbortController();
		abortRef.current = abort;
		setPending('relink');
		setStatus('');
		setError('');
		void runAwaitedAudioEditorOperation(run, async () => {
			assertTarget();
			const choice = relinkChoice(await fileService.chooseLinkedVideoOriginal!({ signal: abort.signal }));
			if (!choice) {
				throwIfAborted(abort.signal);
				return;
			}
			const result = await applyOriginalRelink(runtime, fileService, selectedSourceId, choice, {
				signal: abort.signal,
				assertCurrent: assertTarget,
				retain: () => {
					discardChangedRelink();
					changedRelinkRef.current = {
						confirm: signal => applyOriginalRelink(runtime, fileService, selectedSourceId, choice, {
							signal, assertCurrent: assertTarget, allowChangedContent: true,
						}),
						release: () => releaseRelinkChoice(fileService, choice),
					};
					setHasChangedRelink(true);
				},
			});
			if (result === 'relinked') {
				discardChangedRelink();
				setStatus({ key: 'videoProxyOriginalRelinked' });
			}
		}).catch((operationError: unknown) => {
			if (isProxyCancellation(operationError)) setStatus({ key: 'videoProxyCancelled' });
			else setError(feedbackFailure(operationError));
		}).finally(() => {
			if (abortRef.current === abort) abortRef.current = null;
			setPending(null);
		});
	};
	const confirmChangedOriginal = (): void => {
		const choice = changedRelinkRef.current;
		if (!choice || mutationsDisabled) return;
		changedRelinkRef.current = null;
		setHasChangedRelink(false);
		const abort = new AbortController();
		abortRef.current = abort;
		setPending('relink');
		setError('');
		void runAwaitedAudioEditorOperation(run, () => choice.confirm(abort.signal)).then(() => {
			setStatus({ key: 'videoProxyOriginalRelinkedChanged' });
		}, (operationError: unknown) => {
			if (isProxyCancellation(operationError)) setStatus({ key: 'videoProxyCancelled' });
			else setError(feedbackFailure(operationError));
		}).finally(() => {
			if (abortRef.current === abort) abortRef.current = null;
			setPending(null);
		});
	};
	const mutationsDisabled = model.mutationsDisabled || !runtime || pending !== null || !selected;
	const attachExistingAvailable = !fileService.isDesktop || (
		typeof fileService.chooseFiles === 'function'
		&& (typeof fileService.withReadDescriptors === 'function'
			|| typeof fileService.openReadDescriptor === 'function')
	);

	return <AudioEditorDialogShell
		title={label(copy, 'videoProxyTitle', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyTitle)}
		onClose={onClose}
		width={640}
		initialFocus="[data-video-proxy-source]"
		dataAttributes={{ 'data-video-proxy-dialog': 'true' }}
	>
		<div className="audio-editor-video-proxy">
			<p>{label(copy, 'videoProxyDescription',
				VIDEO_PROXY_ADDITIONAL_COPY.videoProxyDescription)}</p>
			<p data-video-proxy-selection-policy="strict">{label(copy, 'videoProxySelectionPolicy',
				VIDEO_PROXY_ADDITIONAL_COPY.videoProxySelectionPolicy)}</p>
			{!model.supported && <p role="status">{label(copy, 'videoProxyUnsupported',
				VIDEO_PROXY_ADDITIONAL_COPY.videoProxyUnsupported)}</p>}
			{model.supported && model.sources.length === 0 && <p role="status">{
				label(copy, 'videoProxyNoSources', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyNoSources)
			}</p>}
			{model.sources.length > 0 && <>
				<label><EditorControlLabel>{label(copy, 'videoProxySource', VIDEO_PROXY_ADDITIONAL_COPY.videoProxySource)}</EditorControlLabel>
					<select data-video-proxy-source value={selectedSourceId ?? ''}
						disabled={pending !== null}
						onChange={(event) => {
							modeGenerationRef.current += 1;
							setSelectedSourceId(event.currentTarget.value || null);
						}}>
						{model.sources.map((source) => <option key={source.id} value={source.id}>{source.name}</option>)}
					</select>
				</label>
				<label><EditorControlLabel>{label(copy, 'videoProxyPreviewMode', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyPreviewMode)}</EditorControlLabel>
					<select value={mode} data-video-proxy-preview-mode={mode}
						disabled={!runtime || pending !== null}
						onChange={(event) => changeMode(event.currentTarget.value)}>
						<option value="original">{label(copy, 'videoProxyModeOriginal', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyModeOriginal)}</option>
						<option value="proxy">{label(copy, 'videoProxyModeProxy', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyModeProxy)}</option>
						<option value="auto">{label(copy, 'videoProxyModeAuto', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyModeAuto)}</option>
					</select>
				</label>
				{selected && <section aria-label={label(copy, 'videoProxyStatus', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyStatus)}>
					<p role={previewTrust === 'stale' || previewTrust === 'unavailable' || previewTrust === 'decoder-unavailable' ? 'alert' : undefined}>{
						proxyTrustLabel(copy, selected.attachmentPresent, previewTrust)
					}</p>
					{!selected.originalAvailable && previewTrust === 'verified' && <p role="status">{
						label(copy, 'videoProxyOfflineEditing',
							VIDEO_PROXY_ADDITIONAL_COPY.videoProxyOfflineEditing)
					}</p>}
					<div>
						{!selected.attachmentPresent && <button type="button" data-video-proxy-generate
							disabled={mutationsDisabled || !selected.originalAvailable}
							onClick={() => { generate(false); }}>{label(copy, 'videoProxyGenerateAttach',
								VIDEO_PROXY_ADDITIONAL_COPY.videoProxyGenerateAttach)}</button>}
						{!selected.attachmentPresent && <button type="button" data-video-proxy-attach-existing
							disabled={mutationsDisabled || !selected.originalAvailable || !attachExistingAvailable}
							onClick={chooseExisting}>{label(copy, 'videoProxyAttachExisting',
								VIDEO_PROXY_ADDITIONAL_COPY.videoProxyAttachExisting)}</button>}
						<input ref={existingFileRef} type="file" accept="video/*" hidden
							data-video-proxy-existing-file
							onChange={(event) => {
								const candidate = event.currentTarget.files?.[0] ?? null;
								event.currentTarget.value = '';
								if (candidate) attachCandidate(candidate);
							}} />
						{selected.attachmentPresent && <button type="button" data-video-proxy-regenerate
							disabled={mutationsDisabled || !selected.originalAvailable}
							onClick={() => { generate(true); }}>{label(copy, 'videoProxyRegenerate', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyRegenerate)}</button>}
						{selected.attachmentPresent && <button type="button" data-video-proxy-detach
							disabled={mutationsDisabled} onClick={detach}>{label(copy, 'videoProxyDetach', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyDetach)}</button>}
						{fileService.linkedVideoOriginalsAvailable && selected.projectBinClipId && <button type="button"
							disabled={mutationsDisabled} onClick={chooseOriginal}>{label(copy, 'videoProxyRelinkOriginal',
								VIDEO_PROXY_ADDITIONAL_COPY.videoProxyRelinkOriginal)}</button>}
					</div>
				</section>}
			</>}
			{pending && progress && <div role="status" aria-live="polite">
				<progress value={progress.completed} max={progress.total} /> {phaseLabel(copy, progress.phase)}
			</div>}
			{pending && abortRef.current && <button type="button" data-video-proxy-cancel
				onClick={() => { abortRef.current?.abort(); }}>{label(copy, 'cancel', 'Cancel')}</button>}
			{hasChangedRelink && <div role="alert">
				<p>{label(copy, 'videoProxyChangedOriginalWarning',
					VIDEO_PROXY_ADDITIONAL_COPY.videoProxyChangedOriginalWarning)}</p>
				<button type="button" disabled={mutationsDisabled} onClick={confirmChangedOriginal}>{
					label(copy, 'videoProxyConfirmChangedOriginal', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyConfirmChangedOriginal)
				}</button>
				<button type="button" disabled={pending !== null} onClick={discardChangedRelink}>{
					label(copy, 'cancel', 'Cancel')
				}</button>
			</div>}
			<p>{label(copy, 'videoProxyDeliveryAuthority',
				VIDEO_PROXY_ADDITIONAL_COPY.videoProxyDeliveryAuthority)}</p>
			<div role="status" aria-live="polite" aria-atomic="true">{error || status}</div>
		</div>
	</AudioEditorDialogShell>;
}

function previewMode(value: string): FramescaperVideoProxyModeRetime {
	return value === 'original' || value === 'proxy' ? value : 'auto';
}

function isProxyCancellation(failure: unknown, depth = 0): boolean {
	if (!failure || typeof failure !== 'object' || depth > 4) return false;
	const { name, cause } = failure as Readonly<{ readonly name?: unknown; readonly cause?: unknown }>;
	return name === 'AbortError'
		|| (name === 'CapturedVideoProxyBodyStagingError' && isProxyCancellation(cause, depth + 1));
}

function proxyTrustLabel(
	copy: Readonly<Record<string, string>>,
	attachmentPresent: boolean,
	trust: FramescaperVideoProxyPreviewTrust,
): string {
	if (!attachmentPresent) return label(copy, 'videoProxyNotAttached', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyNotAttached);
	if (trust === 'verified') {
		return label(copy, 'videoProxyVerified', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyVerified);
	}
	if (trust === 'stale') {
		return label(copy, 'videoProxyStale', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyStale);
	}
	if (trust === 'unavailable') {
		return label(copy, 'videoProxyUnavailable', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyUnavailable);
	}
	if (trust === 'decoder-unavailable') {
		return label(copy, 'videoProxyDecoderUnavailable', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyDecoderUnavailable);
	}
	return label(copy, 'videoProxyUnverified', VIDEO_PROXY_ADDITIONAL_COPY.videoProxyUnverified);
}

function relinkChoice(value: unknown): FramescaperVideoProxyOriginalRelinkCandidate | null {
	if (value === null) return null;
	if (!value || typeof value !== 'object') throw new TypeError('The selected linked original is invalid.');
	const choice = value as Readonly<Record<string, unknown>>;
	if (!(choice.file instanceof File) || typeof choice.locatorId !== 'string'
		|| typeof choice.locatorRevision !== 'string') {
		throw new TypeError('The selected linked original has no exact locator.');
	}
	return Object.freeze({
		file: choice.file,
		locator: Object.freeze({ locatorId: choice.locatorId, locatorRevision: choice.locatorRevision }),
	});
}

async function releaseRelinkChoice(fileService: ProxyFileService, choice: FramescaperVideoProxyOriginalRelinkCandidate): Promise<void> {
	if (!await fileService.releaseLinkedVideoOriginal?.(choice.locator)) {
		throw new Error('The unused linked-video locator was not released.');
	}
}

async function applyOriginalRelink(
	runtime: FramescaperVideoProxyActionRuntime,
	fileService: ProxyFileService,
	sourceId: string,
	choice: FramescaperVideoProxyOriginalRelinkCandidate,
	{ signal, assertCurrent, allowChangedContent, retain }: Readonly<{
		readonly signal: AbortSignal;
		readonly assertCurrent: () => void;
		readonly allowChangedContent?: true;
		readonly retain?: () => void;
	}>,
): Promise<'relinked' | 'confirmation-required'> {
	let transferred = false;
	try {
		throwIfAborted(signal);
		assertCurrent();
		const result = await runtime.relinkOriginal(sourceId, choice, {
			...(allowChangedContent ? { allowChangedContent } : {}),
			signal,
			onLocatorTransferred: () => { transferred = true; },
		});
		if (result === 'confirmation-required') {
			throwIfAborted(signal);
			assertCurrent();
			if (!retain) throw new Error('The confirmed linked video still requires confirmation.');
			retain();
		}
		return result;
	} catch (error) {
		if (transferred) throw error;
		try { await releaseRelinkChoice(fileService, choice); }
		catch (cleanupError) {
			throw new AggregateError([error, cleanupError], 'Video proxy relink and locator cleanup both failed.', { cause: cleanupError });
		}
		throw error;
	}
}

function phaseLabel(copy: Readonly<Record<string, string>>, phase: string): string {
	const key = `videoProxyPhase${phase[0]?.toUpperCase() ?? ''}${phase.slice(1)}`;
	const source: Readonly<Record<string, string>> = VIDEO_PROXY_ADDITIONAL_COPY;
	return label(copy, key, source[key] ?? phase);
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw signal.reason ?? new DOMException('Proxy attachment was cancelled.', 'AbortError');
	}
}

function label(copy: Readonly<Record<string, string>>, key: string, fallback: string): string {
	return copy[`ui.videoProxy.${key}`] || copy[key] || fallback;
}
