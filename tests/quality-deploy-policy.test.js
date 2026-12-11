/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { readWorkflow } from './helpers/workflow-jobs.js';

test('common qualifies the translation update without publishing a product', async () => {
	const sync = await readWorkflow('sync-audacity-translations.yml');
	assert.match(sync, /permissions:\n\s+contents: write\n\s+actions: write/u);
	const dispatch = sync.slice(sync.indexOf('- name: Run the quality gate on the synced layer'));
	assert.match(dispatch, /if: steps\.commit\.outputs\.changed == 'true'/u);
	assert.match(dispatch, /GH_TOKEN: \$\{\{ github\.token \}\}/u);
	assert.match(dispatch, /gh workflow run quality\.yml --ref main/u);
	assert.doesNotMatch(await readWorkflow('quality.yml'), /^ {2}deploy-/mu);
});
