/* SPDX-License-Identifier: AGPL-3.0-only */
import { addDeliveryReportItem } from './delivery-report.ts';
import { clamp, parameterToLinearGain, parameterToPan } from './dawproject-format.ts';
import { dawprojectImportedVolumeCurve } from './dawproject-import-volume-curve.ts';
import { interchangeAutomationLane, interchangeAutomationPoints } from './interchange-automation.ts';
import { canonicalParameterAddressKey, type ParameterAddress } from './parameter-address.ts';
import { AutomationLaneCapacityError } from './automation-lane-thinning-v21.ts';
import { AUTOMATION_LANE_MAXIMUM_CAPTURE_POINTS_V21, AUTOMATION_LANE_MAXIMUM_POINTS_V21 } from './automation-lane-v21.ts';
import type { DawprojectAutomationEvent, DawprojectAutomationPoint } from './dawproject-import-timeline.ts';
import type { Build, ParameterTarget } from './dawproject-import-structure.ts';

interface AutomationTimeline {
	readonly event: DawprojectAutomationEvent;
	readonly unit: string | null;
	readonly points: readonly DawprojectAutomationPoint[];
	readonly order: number;
	readonly start: number;
	readonly end: number;
}

interface AutomationParameter {
	readonly address: ParameterAddress;
	readonly target: ParameterTarget;
	readonly timelines: AutomationTimeline[];
}

export function applyAutomation(events: readonly DawprojectAutomationEvent[], build: Build): void {
	if (events.length) addDeliveryReportItem(build.draft, { code: 'dawproject.automation-clock-converted', disposition: 'converted', severity: 'info', message: 'Arrangement automation is resolved to absolute project samples; musical anchors do not move with subsequent tempo edits.' });
	const parameters = new Map<string, AutomationParameter>();
	for (const [order, event] of events.entries()) {
		const target = event.parameterId ? build.parameters.get(event.parameterId) : undefined;
		if (!target || target.parameter === 'effect' && event.unit !== null && target.unit !== null && event.unit !== target.unit || target.inactive && target.parameter === 'mute') {
			addDeliveryReportItem(build.draft, { code: 'dawproject.automation-omitted', disposition: 'omitted', severity: 'warning',
				data: { parameterId: event.parameterId }, message: 'Automation targets an unavailable parameter; its original points are retained with the imported effect where present.' });
			continue;
		}
		const address: ParameterAddress = target.address ?? { kind: 'strip', strip: target.kind === 'master' ? { kind: 'master' }
			: { kind: target.kind === 'track' ? 'track' : 'mixer-node', id: target.id! },
			parameterId: target.parameter === 'volume' ? 'gain' : target.parameter as 'pan' | 'mute' };
		const unit = event.unit ?? target.unit;
		const points = event.points.filter(point => Number.isFinite(point.value) || target.parameter === 'volume' && unit === 'decibel' && point.value === Number.NEGATIVE_INFINITY);
		if (points.length < event.points.length) addDeliveryReportItem(build.draft, { code: 'dawproject.automation-nonfinite-omitted', disposition: 'omitted', severity: 'warning', message: 'Nonfinite automation values outside decibel silence are omitted.' });
		if (!points.length) continue;
		const key = canonicalParameterAddressKey(address);
		let parameter = parameters.get(key);
		if (!parameter) { parameter = { address, target, timelines: [] }; parameters.set(key, parameter); }
		parameter.timelines.push({ event, unit, points, order, start: points[0]!.frame, end: points.at(-1)!.frame });
	}
	for (const parameter of parameters.values()) importAutomationParameter(parameter, build);
}

function importAutomationParameter({ address, target, timelines }: AutomationParameter, build: Build): void {
	const sorted = [...timelines].sort((a, b) => a.start - b.start || a.order - b.order);
	const selected = disjointAutomationTimelines(sorted);
	const parameterId = timelines[0]!.event.parameterId;
	if (selected.length !== sorted.length) addDeliveryReportItem(build.draft, { code: 'dawproject.automation-replaced', disposition: 'converted', severity: 'warning',
		data: { parameterId }, message: 'Overlapping automation timelines address the same parameter. The last timeline is used for each conflicting group.' });
	const minimum = target.minimum ?? (target.parameter === 'pan' ? -1 : 0), maximum = target.maximum ?? (target.parameter === 'volume' ? 4 : 1);
	let clamped = false, silenceRamp = false;
	const output: DawprojectAutomationPoint[] = [];
	try {
		for (const { unit, points } of selected) {
			const convert = (value: number): number => {
				const converted = target.convert ? target.convert(value) : target.parameter === 'volume' ? parameterToLinearGain(value, unit) ?? 1
					: target.parameter === 'pan' ? parameterToPan(value, unit) ?? 0 : value ? 1 : 0;
				const admitted = clamp(converted, minimum, maximum);
				if (admitted !== converted) clamped = true;
				return admitted;
			};
			const source = target.parameter === 'mute' ? points.map(point => ({ ...point, interpolation: 'hold' as const })) : points;
			const converted = interchangeAutomationPoints(source, convert, { allowNegativeInfinity: target.parameter === 'volume' && unit === 'decibel' });
			if (converted.length > AUTOMATION_LANE_MAXIMUM_CAPTURE_POINTS_V21 - output.length) throw new AutomationLaneCapacityError('Imported automation exceeds its point budget.');
			const previous = output.at(-1);
			if (previous) output[output.length - 1] = { ...previous, interpolation: 'hold' };
			for (const point of converted) output.push(point);
			silenceRamp ||= source.some((point, index) => point.interpolation === 'linear' && source[index + 1]
				&& (point.value === Number.NEGATIVE_INFINITY || source[index + 1]!.value === Number.NEGATIVE_INFINITY));
		}
		const lane = interchangeAutomationLane(output, address, build.createStableId);
		if (!lane) return;
		build.automationLanes.push(lane);
		if (target.parameter === 'mute' && target.kind === 'group') { const folder = build.folders.find(folder => folder.id === target.id); if (folder) folder.mute = false; }
		if (target.parameter === 'volume' && address.kind === 'strip') {
			const owner = target.kind === 'master' ? build.master : target.kind === 'track' ? build.tracks.find(track => track.id === target.id)
				: [...build.groups, ...build.sends].find(strip => strip.id === target.id);
			if (owner) {
				owner.gain = 1;
				owner.envelope = dawprojectImportedVolumeCurve(lane.points.map((point, index) => ({
					frame: Number(point.position), value: point.value, interpolation: lane.segments[index]?.kind === 'hold' ? 'hold' : 'linear',
				})), 'linear', 4);
			}
		}
		addDeliveryReportItem(build.draft, { code: 'dawproject.automation-preserved', disposition: 'preserved', severity: 'info',
			data: { parameterId, points: lane.points.length }, message: 'Automation is retained as an editable lane, including held segments.' });
	} catch (error) {
		if (!(error instanceof AutomationLaneCapacityError)) throw error;
		addDeliveryReportItem(build.draft, { code: 'dawproject.automation-capacity-omitted', disposition: 'omitted', severity: 'warning',
			data: { parameterId, maximumPoints: AUTOMATION_LANE_MAXIMUM_POINTS_V21 },
			message: 'The automation curve could not fit the editable point limit. The control keeps its saved static setting.' });
		return;
	}
	if (silenceRamp) addDeliveryReportItem(build.draft, { code: 'dawproject.automation-infinity-converted', disposition: 'converted', severity: 'warning', message: 'Ramps adjacent to infinite dB silence use linear gain. Other ramps retain their authored units.' });
	if (clamped) addDeliveryReportItem(build.draft, { code: 'dawproject.automation-gain-clamped', disposition: 'converted', severity: 'warning', message: 'Automation values outside the destination parameter range are limited to that range.' });
}

/** Use the last authored list in each overlapping cluster where precedence is unspecified. */
function disjointAutomationTimelines(sorted: readonly AutomationTimeline[]): readonly AutomationTimeline[] {
	const selected: AutomationTimeline[] = [];
	let clusterEnd = Number.NEGATIVE_INFINITY;
	for (const timeline of sorted) {
		if (timeline.start > clusterEnd) selected.push(timeline);
		else if (timeline.order > selected.at(-1)!.order) selected[selected.length - 1] = timeline;
		clusterEnd = Math.max(timeline.end, clusterEnd);
	}
	return selected;
}
