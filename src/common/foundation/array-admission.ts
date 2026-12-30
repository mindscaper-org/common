/* SPDX-License-Identifier: AGPL-3.0-only */

export function arrayOrEmpty<T>(value: T[] | null | undefined): T[];
export function arrayOrEmpty<T>(value: readonly T[] | null | undefined): readonly T[];
export function arrayOrEmpty(value: unknown): unknown[];
export function arrayOrEmpty(value: unknown): readonly unknown[] {
	return Array.isArray(value) ? value : [];
}
