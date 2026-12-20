/* SPDX-License-Identifier: AGPL-3.0-only */

import { useId, useRef, type ChangeEvent } from 'react';
import { Button } from '@soundscaper/design-system/Button';
import { DialogFooter } from '@soundscaper/design-system/Footer';
import { IMPORT_FILE_EXTENSION_LIST } from '../../import-file-extensions.ts';
import type { SesxBrowserMediaDecision } from '../../sesx-format.ts';
import AudioEditorDialogShell from '../AudioEditorDialogShell.tsx';
import type { SesxBrowserMediaPrompt } from './useSesxBrowserMediaDecision.ts';

interface SesxBrowserMediaDialogProps {
	readonly copy: Readonly<{
		cancel: string;
		sesxMediaChoiceTitle: string;
		sesxMediaChoiceDescription: string;
		sesxMediaChoiceFiles: string;
		sesxMediaChoiceFolder: string;
		sesxMediaChoiceOffline: string;
		sesxMediaChoiceMore: string;
	}>;
	readonly prompt: SesxBrowserMediaPrompt;
	onClose(): void;
	onSettle(decision: SesxBrowserMediaDecision): void;
}

const MAX_SHOWN_NAMES = 10;
const AUDIO_FILE_ACCEPT = `audio/*,application/ogg,application/x-ogg,${IMPORT_FILE_EXTENSION_LIST}`;

export default function SesxBrowserMediaDialog({ copy, prompt, onClose, onSettle }: SesxBrowserMediaDialogProps) {
	const fileInput = useRef<HTMLInputElement>(null);
	const folderInput = useRef<HTMLInputElement>(null);
	const descriptionId = useId();
	const hasFolderInput = typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype;
	const omittedNames = prompt.missingNames.length - MAX_SHOWN_NAMES;
	const chooseFiles = (event: ChangeEvent<HTMLInputElement>) => {
		const files = [...(event.currentTarget.files ?? [])];
		event.currentTarget.value = '';
		if (files.length) onSettle({ kind: 'files', files });
	};
	return <AudioEditorDialogShell title={copy.sesxMediaChoiceTitle} width={600} onClose={onClose}
		initialFocus="[data-sesx-media-cancel]" ariaDescribedBy={descriptionId}
		dataAttributes={{ 'data-sesx-media-dialog': true }}
		footer={<DialogFooter className="audio-editor-dialog-footer" rightContent={<>
			<Button variant="secondary" data-sesx-media-cancel onClick={onClose}>{copy.cancel}</Button>
			<Button variant="secondary" data-sesx-open-offline onClick={() => onSettle({ kind: 'offline' })}>{copy.sesxMediaChoiceOffline}</Button>
			{hasFolderInput && <Button variant="secondary" onClick={() => folderInput.current?.click()}>{copy.sesxMediaChoiceFolder}</Button>}
			<Button variant="primary" onClick={() => fileInput.current?.click()}>{copy.sesxMediaChoiceFiles}</Button>
		</>} />}>
		<p>{prompt.fileName}</p>
		<p id={descriptionId}>{copy.sesxMediaChoiceDescription}</p>
		<ul>{prompt.missingNames.slice(0, MAX_SHOWN_NAMES).map((name, index) => <li key={`${index}:${name}`}>{name}</li>)}</ul>
		{omittedNames > 0 && <p>{copy.sesxMediaChoiceMore.replace('{count}', String(omittedNames))}</p>}
		<input ref={fileInput} type="file" hidden multiple accept={AUDIO_FILE_ACCEPT}
			data-sesx-audio-file-input aria-label={copy.sesxMediaChoiceFiles} onChange={chooseFiles} />
		{hasFolderInput && <input ref={folderInput} type="file" hidden multiple {...{ webkitdirectory: '' }}
			data-sesx-audio-folder-input aria-label={copy.sesxMediaChoiceFolder} onChange={chooseFiles} />}
	</AudioEditorDialogShell>;
}
