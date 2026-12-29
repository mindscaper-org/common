/* SPDX-License-Identifier: AGPL-3.0-only */
import { createDefaultMixerGraphV21, defaultMixerChannelMapV21, MIXER_GRAPH_V21_MAX_ITEMS, mixerEndpointKeyV21, normalizeMixerGraphV21, type MixerEdgeV21, type MixerEndpointV21, type MixerStripV21 } from './mixer-graph-v21.ts';
import { interchangeAutomationLane } from './interchange-automation.ts';
import { canonicalParameterAddressKey, type ParameterAddress, type StripRef } from './parameter-address.ts';
import { stripParameterDescriptor, effectParameterInventory } from './effect-parameter-descriptors.ts';
import { AUTOMATION_LANE_MAXIMUM_CAPTURE_POINTS_V21, AUTOMATION_LANE_MAXIMUM_POINTS_V21, normalizeAutomationLaneV21, type AutomationLaneV21 } from './automation-lane-v21.ts';
import { AutomationLaneCapacityError } from './automation-lane-thinning-v21.ts';
import { scaleSampleFrame } from './timeline-time.ts';
import { timelineImportIssue, type TimelineInterchangeAutomation, type TimelineInterchangeDocument, type TimelineInterchangeStrip } from './timeline-interchange-types.ts';
import type { DeliveryReportItem } from './delivery-report.ts';
import { clamp as clampNumber } from '../foundation/number-clamp.ts';

type OutputDestination = Extract<MixerEndpointV21, { kind: 'master' | 'mixer-node' }>;
interface OutputAssignment { readonly destination: OutputDestination; readonly channelMap: readonly number[] }
interface OutputReplacement { readonly assignments: readonly OutputAssignment[]; readonly fallbacks: readonly DeliveryReportItem[] }

/** Materialize native graph identities before resolving sends and automation addresses. */
export function timelineInterchangeMix(document: TimelineInterchangeDocument, trackIds: ReadonlyMap<string, string>,
	tracks: readonly Record<string, unknown>[], sampleRate: number, createId: (prefix: string) => string, trackWidths: ReadonlyMap<string, number> = new Map(), folderIds: ReadonlyMap<string, string> = new Map()) {
	const issues: DeliveryReportItem[] = [], automationLanes: AutomationLaneV21[] = [];
	const unadmittedCurves: { address: ParameterAddress; unit: NonNullable<TimelineInterchangeAutomation['unit']>; points: string }[] = [];
	let retainedPoints = 0;
	let clampedValues = 0;
	const busIds = new Map((document.buses ?? []).map(bus => [bus.id, folderIds.get(bus.id) ?? createId('bus')]));
	const groups: MixerStripV21[] = (document.buses ?? []).map(bus => ({
		id: busIds.get(bus.id)!, name: bus.name, color: 'auto', gain: bounded(bus.gain ?? 1, 0, 4), pan: bounded(bus.pan ?? 0, -1, 1),
		mute: folderIds.has(bus.id) ? false : bus.mute ?? false, solo: folderIds.has(bus.id) ? false : bus.solo ?? false, collapsed: false, effectsActive: true, effects: bus.effects ?? [], channelCount: bus.channelCount ?? 2,
	}));
	const masterChannels = document.masterChannels ?? 2;
	const audioTracks = tracks.filter(track => track.type === 'audio')
		.map(track => ({ id: String(track.id), channelCount: trackWidths.get(String(track.id)) ?? 2 }));
	const base = createDefaultMixerGraphV21(audioTracks, masterChannels);
	const edges: MixerEdgeV21[] = [...base.edges.filter(edge => edge.source.kind === 'master')];
	const widths = new Map([...trackWidths, ...groups.map(bus => [bus.id, bus.channelCount] as const)]);
	const lanes = new Map<string, AutomationLaneV21>();
	const outputReplacements = new Map<number, OutputReplacement>();
	const append = (strip: TimelineInterchangeStrip, owner: StripRef, passThroughRouteChannels = false) => {
		const edgeIds = new Map<string, string>();
		if (owner.kind !== 'master') {
			const target = strip.output ? busIds.get(strip.output) : undefined;
			const connected = strip.output !== null && (!strip.output || Boolean(target));
			const fallbacks: DeliveryReportItem[] = [];
			if (strip.output && !target) fallbacks.push(timelineImportIssue(document.format, 'routing-target-missing', 'An unresolved output is retained as a silent assignment.', 'missing', { target: strip.output }));
			const sourceChannels = widths.get(owner.id) ?? 2;
			const destinationChannels = target ? widths.get(target)! : masterChannels;
			const destination: OutputDestination = target ? { kind: 'mixer-node', id: target } : { kind: 'master' };
			const portMap = strip.outputPortMap;
			if (portMap && portMap.assignments.length > 1) fallbacks.push(timelineImportIssue(document.format, 'output-fanout-converted',
				'Several output destinations could not be restored. The fallback assignment is retained.', 'converted'));
			else if (strip.output === null) fallbacks.push(timelineImportIssue(document.format, 'disconnected-output-converted',
				'An unassigned output is represented by a silent main assignment.', 'converted'));
			let channelMap = passThroughRouteChannels ? [] : defaultMixerChannelMapV21(sourceChannels, destinationChannels);
			const assignments: OutputAssignment[] = [];
			if (portMap?.sourceChannels === sourceChannels) for (const assignment of portMap.assignments) {
				const bus = assignment.target === null ? undefined : busIds.get(assignment.target);
				if ((!bus && assignment.target !== null) || assignment.channelMap.length !== (bus ? widths.get(bus) : masterChannels)) break;
				assignments.push({ destination: bus ? { kind: 'mixer-node', id: bus } : { kind: 'master' }, channelMap: assignment.channelMap });
			}
			if (assignments.length && assignments.length === portMap?.assignments.length) {
				const first = assignments[0]!;
				if (connected && assignments.length === 1 && mixerEndpointKeyV21(first.destination) === mixerEndpointKeyV21(destination)) {
					channelMap = [...first.channelMap];
				} else outputReplacements.set(edges.length, { assignments, fallbacks });
			} else issues.push(...fallbacks);
			edges.push({ id: createId('assignment'), kind: 'assignment', source: owner,
				destination, position: 'post-fader', level: connected ? 1 : 0,
				enabled: true, channelMap });
		}
		for (const send of strip.sends ?? []) {
			const target = busIds.get(send.target);
			if (!target) { issues.push(timelineImportIssue(document.format, 'send-target-missing', 'An unresolved send target is omitted.', 'missing', { target: send.target })); continue; }
			const id = createId('send'); edgeIds.set(send.id, id);
			edges.push({ id, kind: 'send', source: owner, destination: { kind: 'mixer-node', id: target }, position: send.position,
				level: bounded(send.level, 0, 4), enabled: send.enabled, channelMap: defaultMixerChannelMapV21(owner.kind === 'master' ? masterChannels : widths.get(owner.id) ?? 2, widths.get(target)!) });
		}
		for (const curve of strip.automation ?? []) {
			let address: ParameterAddress;
			const parameter = curve.parameter;
			if (typeof parameter === 'string') address = { kind: 'strip', strip: owner, parameterId: parameter };
			else if ('sendId' in parameter) {
				const edgeId = edgeIds.get(parameter.sendId); if (!edgeId) continue;
				address = { kind: 'edge', edgeId, parameterId: 'level' };
			} else address = { kind: 'effect', strip: owner, ...parameter };
			const effect = address.kind === 'effect' ? strip.effects?.find(effect => effect.id === address.effectId) : null;
			const descriptor = address.kind === 'effect'
				? effect && effect.type !== 'missing' ? effectParameterInventory(owner, effect, { sampleRate }).descriptors.find(value => value.id === canonicalParameterAddressKey(address)) : undefined
				: stripParameterDescriptor(address);
			if (!descriptor?.automatable) { issues.push(timelineImportIssue(document.format, 'automation-target-unavailable', 'Automation for an unavailable effect parameter is retained in its opaque effect state.')); continue; }
			const points = curve.points.map(point => ({ ...point, ...(parameter === 'mute' && { interpolation: 'hold' as const }), frame: scaleSampleFrame(point.frame, document.sampleRate, sampleRate, 'point') }));
			let lane: AutomationLaneV21 | null;
			try {
				lane = interchangeAutomationLane(points, address, createId, value => bounded(curve.unit === 'decibel' ? 10 ** (value / 20)
					: curve.unit === 'normalized' ? value * 2 - 1 : value, descriptor.minimum, descriptor.maximum));
			} catch (error) {
				if (!(error instanceof AutomationLaneCapacityError)) throw error;
				const retainedCurve = curve.points.length <= AUTOMATION_LANE_MAXIMUM_CAPTURE_POINTS_V21 - retainedPoints;
				if (retainedCurve) {
					// Store source-clock points as inert text within the existing project structure budget.
					unadmittedCurves.push({ address, unit: curve.unit ?? 'linear', points: JSON.stringify(curve.points) });
					retainedPoints += curve.points.length;
				}
				issues.push(timelineImportIssue(document.format, 'automation-capacity-omitted',
					'The automation curve could not fit the editable point limit. The control keeps its saved static setting.', 'omitted',
					{ address, authoredPoints: curve.points.length, maximumPoints: AUTOMATION_LANE_MAXIMUM_POINTS_V21, retainedCurve }));
				continue;
			}
			if (!lane) continue;
			const admitted = normalizeAutomationLaneV21(lane, { descriptor });
			const key = canonicalParameterAddressKey(address);
			if (lanes.has(key)) throw new RangeError('Imported automation has duplicate parameter ownership.');
			lanes.set(key, admitted);
		}
	};
	for (const track of document.tracks) { const id = trackIds.get(track.id); if (id && track.kind === 'audio') append({ ...track, ...(!!(track.output === undefined && track.folderId) && { output: track.folderId }) }, { kind: 'track', id }, track.passThroughRouteChannels); }
	const folderParents = new Map(document.folders?.map(folder => [folder.id, folder.parentFolderId]));
	for (const bus of document.buses ?? []) append({ ...bus, ...(!!(bus.output === undefined && folderParents.get(bus.id)) && { output: folderParents.get(bus.id)! }) }, { kind: 'mixer-node', id: busIds.get(bus.id)! });
	append(document.master ?? {}, { kind: 'master' });
	const routedEdges = replaceOutputAssignments(edges, outputReplacements, createId, issues);
	automationLanes.push(...lanes.values());
	const mixer = normalizeMixerGraphV21({ ...base, groups, edges: routedEdges });
	if (clampedValues) issues.push(timelineImportIssue(document.format, 'mix-value-clamped', 'Mix controls outside their destination ranges are limited to those ranges.', 'converted', { values: clampedValues }));
	if (automationLanes.length || groups.length || document.tracks.some(track => track.effects?.length)) issues.push(timelineImportIssue(document.format,
		'mix-preserved', 'Supported mix routing, automation and effect records were imported. Foreign processors remain bypassed.', 'preserved',
		{ automationLanes: automationLanes.length, buses: groups.length, sends: edges.filter(edge => edge.kind === 'send').length }));
	return { mixer, automationLanes, issues, ...(!!unadmittedCurves.length && {
		unadmittedAutomation: { format: document.format, sampleRate: document.sampleRate, curves: unadmittedCurves },
	}) };

	function bounded(value: number, minimum: number, maximum: number): number {
		if (!Number.isFinite(value)) throw new RangeError('Imported mix controls must be finite.');
		const imported = clampNumber(value, minimum, maximum);
		if (imported !== value) clampedValues++;
		return imported;
	}
}

/** Admit a strip's destinations together and retain its existing assignment if any fails. */
function replaceOutputAssignments(edges: readonly MixerEdgeV21[], replacements: ReadonlyMap<number, OutputReplacement>,
	createId: (prefix: string) => string, issues: DeliveryReportItem[]): readonly MixerEdgeV21[] {
	if (!replacements.size) return edges;
	const predecessors = new Map<string, Map<string, number>>();
	for (const edge of edges) addEdge(edge, 1);
	let edgeCount = edges.length;
	const admitted = new Map<number, readonly MixerEdgeV21[]>();
	for (const [index, { assignments, fallbacks }] of replacements) {
		const edge = edges[index]!;
		const nextCount = edgeCount + assignments.length - 1;
		if (nextCount > MIXER_GRAPH_V21_MAX_ITEMS || wouldCycle(edge, assignments)) {
			issues.push(...fallbacks);
			continue;
		}
		const next = assignments.map((assignment, position) => ({ ...edge, ...assignment, level: 1, id: position === 0 ? edge.id : createId('assignment') }));
		addEdge(edge, -1);
		for (const added of next) addEdge(added, 1);
		admitted.set(index, next);
		edgeCount = nextCount;
	}
	return edges.flatMap((edge, index) => admitted.get(index) ?? [edge]);

	function addEdge(edge: MixerEdgeV21, change: 1 | -1): void {
		if (!edge.enabled || (edge.destination.kind !== 'master' && edge.destination.kind !== 'mixer-node')) return;
		const source = mixerEndpointKeyV21(edge.source), destination = mixerEndpointKeyV21(edge.destination);
		const previous = predecessors.get(destination) ?? new Map<string, number>();
		const count = (previous.get(source) ?? 0) + change;
		if (count > 0) previous.set(source, count);
		else previous.delete(source);
		predecessors.set(destination, previous);
	}

	function wouldCycle(edge: MixerEdgeV21, assignments: readonly OutputAssignment[]): boolean {
		if (edge.source.kind === 'track') return false;
		const destinations = new Set(assignments.map(assignment => mixerEndpointKeyV21(assignment.destination)));
		const pending = [mixerEndpointKeyV21(edge.source)];
		const visited = new Set(pending);
		for (let index = 0; index < pending.length; index += 1) {
			const endpoint = pending[index]!;
			if (destinations.has(endpoint)) return true;
			for (const previous of predecessors.get(endpoint)?.keys() ?? []) if (!visited.has(previous)) {
				visited.add(previous);
				pending.push(previous);
			}
		}
		return false;
	}
}
