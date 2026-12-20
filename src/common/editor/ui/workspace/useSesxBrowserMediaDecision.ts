/* SPDX-License-Identifier: AGPL-3.0-only */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SesxBrowserMediaDecision, SesxBrowserMediaRequest } from '../../sesx-format.ts';

export type SesxBrowserMediaPrompt = Pick<SesxBrowserMediaRequest, 'fileName' | 'missingNames'>;

interface PendingChoice {
	readonly prompt: SesxBrowserMediaPrompt;
	readonly projectSession: string;
	readonly signal: AbortSignal;
	finish(decision: SesxBrowserMediaDecision): boolean;
}

const CANCEL = Object.freeze({ kind: 'cancel' });

export function useSesxBrowserMediaDecision(readProjectSession: () => string) {
	const projectSession = readProjectSession();
	const active = useRef(false);
	const pending = useRef<PendingChoice | null>(null);
	const [prompt, setPrompt] = useState<SesxBrowserMediaPrompt | null>(null);

	useEffect(() => {
		active.current = true;
		return () => {
			active.current = false;
			pending.current?.finish(CANCEL);
		};
	}, []);
	useEffect(() => () => { pending.current?.finish(CANCEL); }, [readProjectSession]);
	useEffect(() => {
		const choice = pending.current;
		if (choice && choice.projectSession !== projectSession) choice.finish(CANCEL);
	}, [projectSession]);

	const request = useCallback((value: SesxBrowserMediaRequest): Promise<SesxBrowserMediaDecision> => {
		if (!active.current || value.signal.aborted) return Promise.resolve(CANCEL);
		pending.current?.finish(CANCEL);
		return new Promise(resolve => {
			const nextPrompt = { fileName: value.fileName, missingNames: value.missingNames };
			const cancel = () => { choice.finish(CANCEL); };
			const choice: PendingChoice = {
				prompt: nextPrompt,
				projectSession: readProjectSession(),
				signal: value.signal,
				finish(decision) {
					if (pending.current !== choice) return false;
					pending.current = null;
					value.signal.removeEventListener('abort', cancel);
					if (active.current) setPrompt(null);
					resolve(decision);
					return true;
				},
			};
			pending.current = choice;
			value.signal.addEventListener('abort', cancel, { once: true });
			if (value.signal.aborted) cancel();
			else setPrompt(nextPrompt);
		});
	}, [readProjectSession]);

	const settle = useCallback((expected: SesxBrowserMediaPrompt | null, decision: SesxBrowserMediaDecision): boolean => {
		const choice = pending.current;
		if (!choice || choice.prompt !== expected) return false;
		return choice.finish(choice.signal.aborted || choice.projectSession !== readProjectSession() ? CANCEL : decision);
	}, [readProjectSession]);
	return { prompt, request, settle };
}
