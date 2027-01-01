/* SPDX-License-Identifier: AGPL-3.0-only */

import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '@soundscaper/design-system/Icon';
import { ContextMenu } from '@soundscaper/design-system/ContextMenu';
import { ContextMenuItem } from '@soundscaper/design-system/ContextMenuItem';
import EffectPresetMenuPortal from './EffectPresetMenuPortal.tsx';
import { useMenuTriggerDismissal } from '../use-menu-trigger-dismissal.ts';

interface Props {
	readonly labels: Readonly<{ create: string; import: string; export: string; delete: string }>;
	readonly selectedId: string | null;
	readonly exportDisabled: boolean;
	readonly exportFormats?: Readonly<{ legacy: string; audacity41: string; onAudacity41: () => void }>;
	onCreate(): void;
	onImport(): void;
	onExport(): void;
	onDelete(): void;
}

/** Library deletion can permanently disable its pressed control. */
export default function MacroLibraryActions({ labels, selectedId, exportDisabled, exportFormats,
	onCreate, onImport, onExport, onDelete }: Props) {
	const createRef = useRef<HTMLButtonElement>(null);
	const deleteRef = useRef<HTMLButtonElement>(null);
	const exportRef = useRef<HTMLButtonElement>(null);
	const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
	const consumeExportDismissal = useMenuTriggerDismissal(exportRef, position !== null);
	const deleting = useRef<HTMLButtonElement | null>(null);
	useLayoutEffect(() => {
		const control = deleting.current;
		if (!control) return;
		deleting.current = null;
		const document = control.ownerDocument;
		if (selectedId || document.activeElement !== control && document.activeElement !== document.body) return;
		createRef.current?.focus();
	}, [selectedId]);
	const remove = () => {
		const control = deleteRef.current;
		deleting.current = control?.ownerDocument.activeElement === control ? control : null;
		onDelete();
	};
	const closeExport = () => {
		setPosition(null);
		exportRef.current?.focus({ preventScroll: true });
	};
	const showExport = () => {
		if (!exportFormats) { onExport(); return; }
		if (consumeExportDismissal() || position) { closeExport(); return; }
		const bounds = exportRef.current?.getBoundingClientRect();
		if (bounds) setPosition({ x: bounds.left, y: bounds.bottom });
	};
	const actions = [
		{ key: 'create', icon: 'plus', disabled: false, invoke: onCreate },
		{ key: 'import', icon: 'import', disabled: false, invoke: onImport },
		{ key: 'export', icon: 'export', disabled: exportDisabled, invoke: showExport },
		{ key: 'delete', icon: 'trash', disabled: !selectedId, invoke: remove },
	] as const;
	return <div className="audio-editor-macros-palette__library-actions">
		{actions.map(action => <button key={action.key} type="button"
			ref={action.key === 'create' ? createRef : action.key === 'delete' ? deleteRef : action.key === 'export' ? exportRef : undefined}
			className="audio-editor-macros-palette__icon-button" aria-label={labels[action.key]}
			aria-haspopup={action.key === 'export' && exportFormats ? 'menu' : undefined}
			aria-expanded={action.key === 'export' && exportFormats ? position !== null : undefined}
			disabled={action.disabled} onClick={action.invoke}>
			<Icon name={action.icon} size={16} />
		</button>)}
		{position && exportFormats && <EffectPresetMenuPortal target={exportRef.current}>
			<ContextMenu isOpen autoFocus x={position.x} y={position.y} onClose={closeExport} ariaLabel={labels.export}>
				<ContextMenuItem label={exportFormats.legacy} onClick={() => { closeExport(); onExport(); }} />
				<ContextMenuItem label={exportFormats.audacity41} onClick={() => { closeExport(); exportFormats.onAudacity41(); }} />
			</ContextMenu>
		</EffectPresetMenuPortal>}
	</div>;
}
