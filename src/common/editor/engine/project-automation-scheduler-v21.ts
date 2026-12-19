/* SPDX-License-Identifier: AGPL-3.0-only */

import { prepareAutomationLaneForSchedulingV21 } from '../automation-lane-v21.ts';
import { hasProductionMixerProjectAuthority } from '../project-schema-version.ts';
import {
	MAXIMUM_AUTOMATION_REPLAY_EVENTS_V21,
	prepareAutomationLaneEventPlanV21,
	visitAutomationLaneEventBatchesV21,
	type ScheduleAutomationLaneOptionsV21,
} from './automation-lane-scheduler-v21.ts';
import type {
	ScheduledParameterEvent,
	ScheduledParameterRegistry,
} from './scheduled-parameter-registry.ts';
import type { EngineProject } from './types.ts';

const MAXIMUM_REUSED_PROJECT_AUTOMATION_EVENTS = 16_384;

export interface ScheduledProjectAutomationLaneV21 {
	readonly laneId: string;
	readonly events: readonly ScheduledParameterEvent[];
}

/** Schedule one complete graph window after preflighting every lane target and event bound. */
export function scheduleProjectAutomationLanesV21(
	project: EngineProject,
	registry: Pick<ScheduledParameterRegistry, 'get' | 'getSuspendedParameter'>,
	options: ScheduleAutomationLaneOptionsV21 & Readonly<{ collectEvents?: boolean }>,
): readonly ScheduledProjectAutomationLaneV21[] {
	if (!hasProductionMixerProjectAuthority(project)) return Object.freeze([]);
	if (!Array.isArray(project.automationLanes)) {
		throw new TypeError('A V21 project requires an automationLanes array.');
	}
	const lanes = project.automationLanes.map((value) => prepareAutomationLaneForSchedulingV21(value));
	const activeLanes = [];
	let retainedEvents = 0;
	let batchedEventCount = 0;
	const accountForBatches = (count: number): void => {
		batchedEventCount += count;
		if (batchedEventCount > MAXIMUM_AUTOMATION_REPLAY_EVENTS_V21) {
			throw new RangeError('Project automation exceeds its bounded batched event replay.');
		}
	};
	for (const lane of lanes) {
		const target = registry.get(lane.address);
		const descriptor = target?.descriptor ?? registry.getSuspendedParameter(lane.address);
		if (!descriptor) throw new ReferenceError(`Automation lane ${lane.id} has no active graph target.`);
		const compilation = {
			fromFrame: options.fromFrame,
			toFrame: options.toFrame,
			sampleRate: options.sampleRate,
			tempoMap: options.tempoMap,
			descriptor,
			maximumEvents: options.maximumEvents,
		};
		const allowBatches = !target || target.binding.kind === 'audio-param';
		const plan = prepareAutomationLaneEventPlanV21(lane, compilation, allowBatches);
		const events = plan.events;
		const batchedCount = events === null ? plan.count : 0;
		accountForBatches(batchedCount);
		if (target) {
			// Bound additional preflight ownership even when later graph callbacks
			// invalidate prepared events. Overflow lanes retain full validation.
			const reusable = events !== null && lane.timebase === 'absolute-samples'
				&& events.length <= MAXIMUM_REUSED_PROJECT_AUTOMATION_EVENTS - retainedEvents;
			if (reusable) retainedEvents += events.length;
			activeLanes.push({ lane, events: reusable ? events : null,
				compilation, batchedCount, tolerance: descriptor.automationTolerance });
		}
	}
	const report: ScheduledProjectAutomationLaneV21[] = [];
	for (const { lane, events: prepared, compilation, batchedCount, tolerance } of activeLanes) {
		// A preceding target can retire/rebind a later lane while publishing its
		// message. Always resolve the current handle after the atomic preflight.
		const target = registry.get(lane.address);
		if (!target) throw new ReferenceError('The automation lane target is not registered in the active audio graph.');
		const descriptor = target.descriptor;
		const sameCompilation = lane.timebase === 'absolute-samples' && descriptor === compilation.descriptor
			&& Object.is(descriptor.automationTolerance, tolerance) && Object.is(options.fromFrame, compilation.fromFrame)
			&& Object.is(options.toFrame, compilation.toFrame) && Object.is(options.sampleRate, compilation.sampleRate)
			&& Object.is(options.maximumEvents, compilation.maximumEvents);
		// Absolute-sample events do not depend on mutable tempo maps. Revalidate
		// descriptor admission even when the expensive curve expansion is reused.
		const planOptions = {
			fromFrame: options.fromFrame, toFrame: options.toFrame, sampleRate: options.sampleRate,
			tempoMap: options.tempoMap, descriptor, maximumEvents: options.maximumEvents,
		};
		let events: readonly ScheduledParameterEvent[] | null;
		const canReuse = prepared !== null || (batchedCount > 0 && target.binding.kind === 'audio-param');
		if (sameCompilation && canReuse) {
			prepareAutomationLaneForSchedulingV21(lane, { descriptor });
			events = prepared;
		} else {
			const plan = prepareAutomationLaneEventPlanV21(lane, planOptions, target.binding.kind === 'audio-param');
			events = plan.events;
			accountForBatches((events === null ? plan.count : 0) - batchedCount);
		}
		const scheduling = {
			fromFrame: options.fromFrame, contextStartTime: options.contextStartTime,
			sampleRate: options.sampleRate, contextSampleRate: options.contextSampleRate,
			transportRate: options.transportRate,
		};
		if (events !== null) {
			target.schedule(events, scheduling);
		} else {
			const collected: ScheduledParameterEvent[] | null = options.collectEvents === false ? null : [];
			target.scheduleAudioParamBatches(write => visitAutomationLaneEventBatchesV21(lane, planOptions, batch => {
				write(batch);
				if (collected) for (const event of batch) collected.push(event);
			}), scheduling);
			events = collected && Object.freeze(collected);
		}
		if (events && options.collectEvents !== false) report.push(Object.freeze({ laneId: lane.id, events }));
	}
	return Object.freeze(report);
}
