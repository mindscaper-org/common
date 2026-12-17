/* SPDX-License-Identifier: AGPL-3.0-only */

export function audacityProjectExportMenu(
	copy: Readonly<Record<string, string>>,
	disabled: boolean,
	actions: Readonly<{ saveAup3: () => unknown; saveAup4: (editableFades?: boolean) => unknown }>,
) {
	return [
		{ id: 'save-aup3', label: copy.saveAsAup3, preserveLabel: true, disabled, onClick: actions.saveAup3 },
		{ id: 'save-aup4', label: copy.saveAsAup4, preserveLabel: true, disabled, onClick: () => actions.saveAup4() },
		{ id: 'save-aup4-editable-fades', label: copy.saveAsAup4EditableFades, preserveLabel: true, disabled,
			onClick: () => actions.saveAup4(true) },
	];
}
