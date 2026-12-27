/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { applyEditorCommand } from '../src/common/editor/commands.js';
import {
	TAKE_COMMAND_NOW as NOW, commandObject, flattenPublication, takeCommandGroup as group, takeCommandProject as project,
} from './helpers/take-comp-command-fixture.ts';

test('flatten command admission checks fresh IDs without recreating the render partition', context => {
	const base = project();
	const command = {
		type: 'take-comp/flatten', groupId: 'group-a', operationId: 'flatten-op', outputId: 'flat-clip',
		preFlattenSnapshot: commandObject(base.takeGroups[0]!), ...flattenPublication(),
	} as const;
	const freeze = Object.freeze;
	let segments = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'kind' in value && ('compRegionId' in value || value.kind === 'silence')) segments++;
		return freeze(value);
	});

	const result = applyEditorCommand(base, command, { now: NOW });
	assert.deepEqual(result.takeGroups, []);
	assert.equal(segments, 0);
	assert.throws(() => applyEditorCommand(base, { ...command, operationId: 'original' }, { now: NOW }),
		/collides with domain identity/u);
});

test('flatten revalidates the submitted group snapshot without readmitting a sibling', context => {
	const sibling = group({
		id: 'group-b', startSample: 600, endSample: 700, lanes: [{ id: 'sibling-lane' }], laneOrder: ['sibling-lane'],
		takes: [{ id: 'sibling-take', laneId: 'sibling-lane', sourceId: 'source-b', startSample: 600, endSample: 700, sourceStartSample: 0 }],
		compRegions: [],
	});
	const base = project([group(), sibling]);
	const command = {
		type: 'take-comp/flatten', groupId: 'group-a', operationId: 'flatten-op', outputId: 'flat-clip',
		preFlattenSnapshot: commandObject(structuredClone(base.takeGroups[0]!)), ...flattenPublication(),
	} as const;
	const set = Map.prototype.set;
	let siblingEnrollments = 0;
	context.mock.method(Map.prototype, 'set', function (this: Map<unknown, unknown>, id: unknown, value: unknown) {
		if (id === 'sibling-take' && value && typeof value === 'object' && 'sourceStartSample' in value
			&& new Error().stack?.includes('flattenGroup')) siblingEnrollments++;
		return set.call(this, id, value);
	});

	const traceLimit = Error.stackTraceLimit;
	Error.stackTraceLimit = 32;
	try {
		const result = applyEditorCommand(base, command, { now: NOW });
		assert.deepEqual(result.takeGroups, [base.takeGroups[1]]);
		assert.equal(siblingEnrollments, 2);
	} finally {
		Error.stackTraceLimit = traceLimit;
	}
});
