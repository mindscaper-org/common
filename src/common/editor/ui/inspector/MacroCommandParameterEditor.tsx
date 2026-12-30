/* SPDX-License-Identifier: AGPL-3.0-only */

import { useEffect, useRef, useState } from 'react';
import {
	audacity41StepForCommand, createMacroCommandStep, macroCommandStepProfile, type MacroCommandStep,
} from '../../macro-command-steps.ts';
import { readAudacity41NativeStep, type Audacity41NativeStep } from '../../audacity-41-macro-step.ts';
import type { MacroCommandParameterDescriptor } from '../../audacity-macro-select-commands.ts';
import EditorControlLabel from '../EditorControlLabel.tsx';
import { thrownValueMessage } from '../../../foundation/thrown-value-message.ts';

interface Props {
	readonly step: MacroCommandStep;
	readonly onChange: (step: MacroCommandStep) => void;
	readonly nativeStepLabel: string;
}

/** Commands retain their optional parameters instead of entering the effect editor. */
export default function MacroCommandParameterEditor({ step, onChange, nativeStepLabel }: Props) {
	const params = macroCommandStepProfile(step.command)?.params ?? [];
	const update = (name: string, value: unknown): void => {
		const next = { ...step.params };
		if (value === undefined) delete next[name];
		else next[name] = value;
		onChange(createMacroCommandStep(step.command, { ...step, params: next }));
	};
	const native = audacity41StepForCommand(step);
	if (native) return <NativeStepData key={step.id} step={native} label={nativeStepLabel} onChange={value => update('step', value)} />;
	return <div className="audio-editor-effect-settings">
		{params.map((descriptor) => descriptor.kind === 'number'
			? <CommandNumber key={descriptor.model} descriptor={descriptor}
				value={step.params[descriptor.model]} onChange={(value) => update(descriptor.model, value)} />
			: <label key={descriptor.model} className="audio-editor-field">
				<EditorControlLabel>{descriptor.native}</EditorControlLabel>
				<select value={String(step.params[descriptor.model] ?? '')}
					onChange={(event) => update(descriptor.model, event.currentTarget.value || undefined)}>
					<option value="">—</option>
					{(descriptor.kind === 'boolean' ? ['true', 'false'] : descriptor.values)?.map((value) => <option key={value} value={value}>
						{descriptor.kind === 'boolean' ? value : descriptor.encode?.(value) ?? value}
					</option>)}
				</select>
			</label>)}
	</div>;
}

function NativeStepData({ step, label, onChange }: Readonly<{
	step: Audacity41NativeStep; label: string; onChange(value: Audacity41NativeStep): void;
}>) {
	const current = JSON.stringify(step, null, 2);
	const [draft, setDraft] = useState(current);
	const [error, setError] = useState('');
	useEffect(() => setDraft(current), [current]);
	return <div className="audio-editor-effect-settings">
		<label className="audio-editor-field"><EditorControlLabel>{label}</EditorControlLabel>
			<textarea rows={8} spellCheck={false} value={draft} onChange={event => setDraft(event.currentTarget.value)} onBlur={() => {
				if (draft === current) {
					setError('');
					return;
				}
				try {
					onChange(readAudacity41NativeStep(JSON.parse(draft) as unknown));
					setError('');
				} catch (cause) { setError(thrownValueMessage(cause)); }
			}} />
		</label>
		{error && <p role="alert" className="audio-editor-field-error">{error}</p>}
	</div>;
}

function CommandNumber({ descriptor, value, onChange }: Readonly<{
	descriptor: MacroCommandParameterDescriptor;
	value: unknown;
	onChange(value: number | undefined): void;
}>) {
	const current = String(value ?? '');
	const [draft, setDraft] = useState(current);
	const cancelled = useRef(false);
	useEffect(() => setDraft(current), [current]);
	return <label className="audio-editor-field">
		<EditorControlLabel>{descriptor.native}</EditorControlLabel>
		<input type="number" step="any" min={descriptor.minimum} max={descriptor.maximum} value={draft}
			onChange={(event) => setDraft(event.currentTarget.value)}
			onBlur={() => {
				if (cancelled.current) { cancelled.current = false; return; }
				if (!draft.trim()) { onChange(undefined); return; }
				const next = Number(draft);
				if (Number.isFinite(next) && next >= (descriptor.minimum ?? -Infinity)
					&& next <= (descriptor.maximum ?? Infinity)) onChange(next);
				else setDraft(current);
			}}
		onKeyDown={(event) => {
			if (event.nativeEvent?.isComposing) return;
			if (event.key === 'Escape') {
					event.preventDefault();
					event.stopPropagation();
					cancelled.current = true;
					setDraft(current);
					event.currentTarget.blur();
				} else if (event.key === 'Enter') {
					event.preventDefault();
					event.currentTarget.blur();
				}
			}} />
	</label>;
}
