/* SPDX-License-Identifier: AGPL-3.0-only */

import { snapshotInertJsonValue } from './inert-json-snapshot.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';
import { isNonBlankString } from '../foundation/scalar-admission.ts';

export const AUDACITY_41_NATIVE_STEP = 'Audacity41Step';

export type Audacity41NativeStep =
	| Readonly<{ command: string; params: Readonly<Record<string, unknown>> }>
	| Readonly<{ macro: string }>
	| Readonly<{ custom: string; data?: unknown }>;

export function readAudacity41NativeStep(value: unknown): Audacity41NativeStep {
	const input = record(snapshotInertJsonValue(value, 'Audacity macro step', { maximumArrayLength: 512, maximumNodes: 1_024 }));
	const names = ['command', 'macro', 'custom'].filter(key => Object.hasOwn(input, key));
	const key = names[0];
	const id = key === undefined ? undefined : input[key];
	if (names.length !== 1 || !isNonBlankString(id) || id.length > 1_024 || /[\p{Cc}]/u.test(id)) {
		throw new TypeError('An Audacity macro step must have one command, macro reference, or custom identifier.');
	}
	if (key === 'macro') return Object.freeze({ macro: id });
	if (key === 'custom') return Object.freeze({ custom: id, ...(!!Object.hasOwn(input, 'data') && { data: input.data }) });
	return Object.freeze({ command: id, params: record(input.params ?? {}) });
}

export function audacity41NativeStepName(step: Audacity41NativeStep): string {
	return 'macro' in step ? step.macro : 'command' in step ? step.command : step.custom;
}

function record(value: unknown): Readonly<Record<string, unknown>> {
	if (!isNonArrayObject(value)) throw new TypeError('Audacity macro data must be an object.');
	return value as Readonly<Record<string, unknown>>;
}
