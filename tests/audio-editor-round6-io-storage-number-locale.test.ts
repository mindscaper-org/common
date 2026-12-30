/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialStorageCapacitySnapshot } from '../src/common/editor/controller/shared/storage-capacity-service.ts';
import { createStorageCapacityViewModel } from '../src/common/editor/ui/storage-capacity-model.ts';

const storage = Object.freeze({
	...createInitialStorageCapacitySnapshot(),
	usage: 2.5 * 1024 ** 3,
	quota: 10 * 1024 ** 3,
	free: 7.5 * 1024 ** 3,
	pressure: 'normal',
	state: 'indexeddb',
	backend: 'indexeddb',
	persistent: true,
	ephemeral: false,
	degradedReason: null,
	lastPreflight: Object.freeze({
		operation: 'project',
		requiredBytes: 1.5 * 1024 ** 2,
		requiredFreeBytes: 1.65 * 1024 ** 2,
		status: 'ready',
	}),
});

for (const locale of ['fr-FR', 'pl-PL', 'de-DE', 'en-US']) {
	test(`storage quantities retain the ${locale} workspace's number format`, () => {
		const model = createStorageCapacityViewModel(storage, locale);
		const formatter = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
		for (const [property, input] of [
			['summary', 7.5],
			['capacity', 2.5],
			['capacity', 10],
		] as const) {
			assert.ok(model[property].includes(`${formatter.format(input)} GB`), model[property]);
		}
		for (const input of [1.5, 1.65] as const) {
			assert.ok(model.preflight.includes(`${formatter.format(input)} MB`), model.preflight);
		}
	});
}
