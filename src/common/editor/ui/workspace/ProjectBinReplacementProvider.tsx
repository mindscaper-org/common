/* SPDX-License-Identifier: AGPL-3.0-only */

import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { EditorProjectBinActionGroup } from '../../controller/composition/project-bin-action-group.ts';
import type { ProjectBinReplacementShortfallMode } from '../../controller/import/project-bin-types.ts';
import ProjectBinMediaChoiceDialog from './ProjectBinMediaChoiceDialog.tsx';
import { WorkspacePanelOverlayPortal } from './WorkspacePanelOverlayPortal.tsx';
import { IMPORT_FILE_EXTENSION_LIST } from '../../import-file-extensions.ts';

type ReplacementTarget = Parameters<EditorProjectBinActionGroup['prepareReplacement']>[2];
type RequestReplacement = (clipId: string, file: File, target?: ReplacementTarget) => void;
type RunOperation = (operation: () => unknown, options?: { clearError: boolean }) => unknown;
type ReplacementActions = Pick<EditorProjectBinActionGroup, 'prepareReplacement' | 'applyReplacement' | 'cancelReplacement'>;

interface Props {
	readonly actions: ReplacementActions;
	readonly projectSession: string;
	readonly blocked: boolean;
	readonly run: RunOperation;
	readonly copy: Readonly<{
		projectBinRelink: string;
		projectBinReplacementShortTitle: string;
		projectBinReplacementShortMessage: string;
		projectBinKeepSpacing: string;
		projectBinContractGaps: string;
		cancel: string;
	}>;
	readonly overlayTarget: Element | null;
	readonly children: ReactNode;
}

interface Session {
	readonly projectSession: string;
	readonly actions: ReplacementActions;
	token: string | null;
}

const ReplacementRequest = createContext<RequestReplacement | null>(null);
const UnboundAudioChoice = createContext<((clipId: string) => void) | null>(null);

export function useProjectBinReplacementRequest(): RequestReplacement | null {
	return useContext(ReplacementRequest);
}

export function useUnboundAudioChoice(): ((clipId: string) => void) | null {
	return useContext(UnboundAudioChoice);
}

/** Hold the review at the workspace level so moving a dock preserves its ownership. */
export function ProjectBinReplacementProvider({ actions, projectSession, blocked, run, copy, overlayTarget, children }: Props) {
	const session = useMemo<Session>(() => ({ projectSession, actions, token: null }), [actions, projectSession]);
	const active = useRef<Session | null>(null);
	const runRef = useRef(run);
	const choiceInput = useRef<HTMLInputElement | null>(null);
	const choiceTarget = useRef<{ readonly session: Session; readonly clipId: string } | null>(null);
	const [review, setReview] = useState<{ readonly session: Session; readonly token: string } | null>(null);
	useLayoutEffect(() => { runRef.current = run; }, [run]);
	useLayoutEffect(() => {
		active.current = session;
		return () => {
			active.current = null;
			choiceTarget.current = null;
			const token = session.token;
			session.token = null;
			if (token !== null) runRef.current(() => session.actions.cancelReplacement(token), { clearError: false });
		};
	}, [session]);
	const request = useCallback<RequestReplacement>((clipId, file, target) => {
		if (active.current !== session || session.token !== null) return;
		runRef.current(async () => {
			const prepared = target ? await session.actions.prepareReplacement(clipId, file, target)
				: await session.actions.prepareReplacement(clipId, file);
			if (!prepared) return;
			if (active.current !== session || session.token !== null) {
				await session.actions.cancelReplacement(prepared.token);
				return;
			}
			if (prepared.requiresChoice) {
				session.token = prepared.token;
				setReview({ session, token: prepared.token });
			} else {
				session.actions.applyReplacement(prepared.token, 'keep-spacing');
			}
		});
	}, [session]);
	const chooseUnboundAudio = useCallback((clipId: string) => {
		if (blocked || active.current !== session || session.token !== null) return;
		choiceTarget.current = { session, clipId };
		choiceInput.current?.click();
	}, [blocked, session]);
	const finish = (mode?: ProjectBinReplacementShortfallMode) => {
		if (active.current !== session || review?.session !== session || review.token !== session.token) return;
		const { token } = review;
		session.token = null;
		setReview(null);
		run(() => mode ? session.actions.applyReplacement(token, mode) : session.actions.cancelReplacement(token));
	};
	return <ReplacementRequest.Provider value={request}>
		<UnboundAudioChoice.Provider value={chooseUnboundAudio}>
			<input ref={choiceInput} type="file" hidden aria-label={copy.projectBinRelink}
				accept={`audio/*,application/ogg,application/x-ogg,${IMPORT_FILE_EXTENSION_LIST}`} onChange={event => {
					const file = event.currentTarget.files?.[0];
					event.currentTarget.value = '';
					const choice = choiceTarget.current;
					choiceTarget.current = null;
					if (!blocked && file && choice?.session === session) request(choice.clipId, file, 'unbound-timeline-audio');
				}} />
			{children}
		</UnboundAudioChoice.Provider>
		{review?.session === session && <WorkspacePanelOverlayPortal target={overlayTarget}>
			<ProjectBinMediaChoiceDialog kind="replacement" title={copy.projectBinReplacementShortTitle}
				message={copy.projectBinReplacementShortMessage} cancelLabel={copy.cancel} onCancel={() => finish()}
				actions={[
					{ label: copy.projectBinKeepSpacing, disabled: blocked, variant: 'secondary', onClick: () => finish('keep-spacing') },
					{ label: copy.projectBinContractGaps, disabled: blocked, onClick: () => finish('contract-gaps') },
				]} />
		</WorkspacePanelOverlayPortal>}
	</ReplacementRequest.Provider>;
}
