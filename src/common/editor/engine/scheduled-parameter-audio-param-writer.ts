/* SPDX-License-Identifier: AGPL-3.0-only */

import { prepareScheduledParameterAudioParamWindowTiming } from './scheduled-parameter-audio-param-time-projector.ts';
import type { ScheduledParameterBinding, ScheduledParameterEvent, ScheduledParameterScheduleOptions } from './scheduled-parameter-registry.ts';

type AudioParamBindings = Extract<ScheduledParameterBinding, { kind: 'audio-param' }>['params'];

/** Use one clock and one preceding event even if the producer delivers several batches. */
export function writeScheduledAudioParamEvents(
	bindings: AudioParamBindings,
	options: ScheduledParameterScheduleOptions & { readonly transportRate: number },
	latencyFrames: number,
	tolerance: number,
	scheduledThroughTime: number | null,
	produce: (write: (event: ScheduledParameterEvent) => void) => void,
): number | null {
	const latencySeconds = latencyFrames / options.contextSampleRate;
	const scheduleStart = options.contextStartTime + latencySeconds;
	// Cancel only on overlap. Contiguous windows share the previous window's closing ramp.
	const cancel = scheduledThroughTime === null
		|| scheduleStart < scheduledThroughTime - 0.5 / options.contextSampleRate;
	const { contextStartTime, fromFrame, framesPerSecond } = prepareScheduledParameterAudioParamWindowTiming(options);
	let previous: Readonly<{ value: number; time: number }> | null = null;
	let throughTime = scheduledThroughTime;
	produce(event => {
		if (!previous && cancel) {
			for (const { param } of bindings) param.cancelScheduledValues?.(scheduleStart);
		}
		const time = contextStartTime + (latencySeconds + (event.frame - fromFrame) / framesPerSecond);
		for (const { param, transformValue, transformLinearRamp } of bindings) {
			const value = transformValue(event.value);
			if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError('transformed parameter value must be a finite number.');
			const from = previous;
			if (event.kind === 'set') param.setValueAtTime(value, time);
			else if (transformLinearRamp && from && time > from.time) transformLinearRamp(
				from.value, event.value, tolerance,
				(nativeValue, progress) => param.linearRampToValueAtTime(nativeValue, from.time + (time - from.time) * progress),
			);
			else param.linearRampToValueAtTime(value, time);
		}
		previous = { value: event.value, time };
		throughTime = time;
	});
	return throughTime;
}
