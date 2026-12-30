import assert from 'node:assert/strict';
import test from 'node:test';

import { thirdPartyNoticeRecordsVersion } from '../scripts/lib/third-party-notice-version.mjs';

test('notice versions must end at the locked package version', () => {
	for (const [input, input2, input3, expected] of [
		['`react` 18.3.10', 'react', '18.3.1', false],
		['`react` 18.3.1 (MIT)', 'react', '18.3.1', true],
		['Electron 38.2.10', 'electron', '38.2.1', false],
		['Electron 38.2.1\n', 'electron', '38.2.1', true],
		['SomeElectron 38.2.1', 'electron', '38.2.1', false],
		['x`react` 18.3.1', 'react', '18.3.1', false],
	]) {
		assert.equal(thirdPartyNoticeRecordsVersion(input, input2, input3), expected);
	}
});
