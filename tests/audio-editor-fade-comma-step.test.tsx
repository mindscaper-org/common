/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import ClipFadesDialog from '../src/common/editor/ui/timeline/ClipFadesDialog.tsx';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { installReactTestDom, reactProps } from './helpers/react-test-dom.ts';
import { enableReactActEnvironment } from './helpers/react-act-environment.ts';

for (const draft of ['0,1', '0.1', '0,1 s']) test(`Fades increments the admitted draft ${JSON.stringify(draft)} without corrupting it`, async () => {
	const dom = installReactTestDom();
	const restoreActEnvironment = enableReactActEnvironment();
	const root = createRoot(dom.container as unknown as Element);
	const previews: Array<{ readonly fadeInFrames?: number }> = [];
	try {
		await act(async () => root.render(<ClipFadesDialog
			clip={{ id: 'take', timelineStartFrame: 0, durationFrames: 48_000 }}
			portalHost={dom.container as unknown as Element} sampleRate={48_000} copy={ENGLISH_COPY}
			blocked={false} onPreview={value => { previews.push(value); }}
			onApply={() => undefined} onClose={() => undefined} />));
		const field = dom.one('.number-stepper__input');
		await act(async () => reactProps(field).onChange({ target: { value: draft } }));
		assert.equal(previews.at(-1)?.fadeInFrames, 4_800);
		const apply = dom.container.querySelectorAll('button').find(button => button.textContent === 'Apply');
		assert.ok(apply);
		assert.equal(reactProps(apply).disabled, false);
		const increment = dom.container.querySelectorAll('button').find(button => button.getAttribute('aria-label') === 'Increase value');
		assert.ok(increment);
		await act(async () => reactProps(increment).onClick());
		assert.equal(reactProps(apply).disabled, false, 'stepping an admitted number must leave a valid fade length');
		assert.equal(previews.at(-1)?.fadeInFrames, 9_600);
	} finally {
		await act(async () => root.unmount());
		restoreActEnvironment();
		dom.restore();
	}
});
