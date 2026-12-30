/* SPDX-License-Identifier: AGPL-3.0-only */

import type { Audacity41NativeStep } from './audacity-41-macro-step.ts';
import { listNyquistPlugins, loadNyquistPluginSource } from './nyquist/plugin-registry.js';
import { parseNyquistPluginHeader } from './nyquist/plugin-parser.js';
import { nyquistArchiveStore } from './nyquist/archive-store.js';
import { isFiniteNumber } from '../foundation/scalar-admission.ts';

const PREFIX = 'command://effects/apply/';
type BundledPlugin = ReturnType<typeof listNyquistPlugins>[number];

export function audacity41NyquistStep(step: Audacity41NativeStep) {
	if (!('command' in step) || !step.command.startsWith(PREFIX)) return null;
	let id: string;
	try { id = decodeURIComponent(step.command.slice(PREFIX.length)); } catch { return null; }
	if (!id.startsWith('Effect_Nyquist_')) return null;
	const plugin = findPlugin(id);
	if (!plugin || plugin.metadata.isTool || !['process', 'generate', 'analyze'].includes(plugin.metadata.role)) return null;
	const controls: Record<string, string | number> = Object.create(null) as Record<string, string | number>;
	const entries = new Map(Object.entries(step.params).map(([name, value]) => [name.toLowerCase(), value]));
	for (const control of plugin.metadata.controls) {
		if (!control.variable) continue;
		const key = control.variable.toLowerCase();
		const value = entries.has(key) ? controlValue(control, entries.get(key)) : control.defaultValue;
		if (typeof value !== 'string' && typeof value !== 'number') return null;
		controls[control.variable] = value;
		entries.delete(key);
	}
	if (entries.size) return null;
	return { ...plugin, controls };
}

function findPlugin(effectId: string) {
	if (!effectId.toLowerCase().endsWith('.ny')) return null;
	const bundled = listNyquistPlugins().find(plugin => matches(plugin, effectId));
	if (bundled) {
		return { metadata: bundled, load: (signal: AbortSignal) => loadNyquistPluginSource(bundled, { signal }) };
	}
	const archived = nyquistArchiveStore.list().find(plugin => effectId.toLowerCase().endsWith(plugin.fileName.toLowerCase()));
	const source = archived && nyquistArchiveStore.source(archived.id);
	if (!source) return null;
	const metadata = parseNyquistPluginHeader(source);
	return matches({ ...metadata, fileName: archived.fileName }, effectId) ? { metadata, load: async () => source } : null;
}

function matches(plugin: Readonly<{ name: string; author: string | null; fileName: string }>, effectId: string) {
	const escapeField = (field: string) => field.replaceAll('_', '\\_');
	const prefix = `Effect_Nyquist_${escapeField(plugin.author ?? 'n/a')}_${escapeField(plugin.name)}_`;
	return effectId.startsWith(prefix)
		&& effectId.slice(prefix.length).replaceAll('\\_', '_').split(/[/\\]/u).at(-1)?.toLowerCase() === plugin.fileName.toLowerCase();
}

function controlValue(control: BundledPlugin['controls'][number], value: unknown): number | string | undefined {
	if (control.kind === 'string') return typeof value === 'string' ? value : undefined;
	if (control.kind === 'choice') {
		return control.options.find((option: Readonly<{ symbol: string; label: string; value: number }>) =>
			value === option.symbol || value === option.label || String(value) === String(option.value))?.value;
	}
	if (control.kind !== 'number') return undefined;
	const numeric = typeof value === 'string' && /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/iu.test(value) ? Number(value) : value;
	if (!isFiniteNumber(numeric)
		|| (control.type.startsWith('int') && !Number.isSafeInteger(numeric))
		|| (control.min !== null && numeric < control.min) || (control.max !== null && numeric > control.max)) return undefined;
	return numeric;
}
