/* SPDX-License-Identifier: AGPL-3.0-only */
import { childElement, childElements, walkXml, type XmlElement } from './dawproject-xml.ts';
import { interchangeMissingEffect } from './interchange-effect-state.ts';
import { interchangeClipEnvelope } from './interchange-clip-envelope.ts';
import { timelineImportIssue, type TimelineInterchangeStrip, type TimelineInterchangeAutomation, type TimelineInterchangeDocument } from './timeline-interchange-types.ts';
import { ARDOUR_SUPERCLOCK_RATE, type ArdourSessionTime } from './ardour-tempo-clock.ts';
import { secondsToSampleFrame, type Rational } from './timeline-time.ts';
import type { InterchangeAutomationPoint } from './interchange-automation.ts';
import { ardourRouteHasFlag } from './ardour-route-flags.ts';
import { ardourRouteId, type indexArdourOutputPorts } from './ardour-output-port-map.ts';
import { composeArdourGainCurves, type ArdourGainFactor } from './ardour-import-gain-curves.ts';
import { ardourSendMuteFactor, projectArdourMuteRouting, type ArdourMixStrip } from './ardour-import-mute-routing.ts';

function ardourAutomationPoints(list: XmlElement, time: ArdourSessionTime, sampleRate: number, origin?: Rational): readonly InterchangeAutomationPoint[] {
	const interpolation = list.attributes['interpolation-style'] ?? 'Linear';
	if (!['Linear', 'Discrete', 'Curved', 'Exponential', 'Logarithmic'].includes(interpolation)) throw new RangeError('Unknown Ardour automation interpolation.');
	const events = childElement(list, 'events')?.text.trim();
	if (!events) return [];
	return events.split(/\r?\n/u).map(line => {
		const [position, value] = line.trim().split(/\s+/u);
		const frame = position?.startsWith('b')
			? secondsToSampleFrame(origin ? time.duration(position, origin) : time.position(position), sampleRate, 'point')
			: Math.round(finite(position?.replace(/^a/u, '')) * (position?.startsWith('a') ? sampleRate / ARDOUR_SUPERCLOCK_RATE : 1));
		return { frame, value: finite(value), interpolation: interpolation === 'Discrete' ? 'hold' as const : 'linear' as const };
	});
}

export function ardourRegionEnvelope(region: XmlElement, time: ArdourSessionTime, origin: Rational, durationFrames: number, sampleRate: number,
	issues: TimelineInterchangeDocument['issues'][number][]) {
	const envelope = childElement(region, 'Envelope'), list = envelope && (childElement(envelope, 'AutomationList') ?? envelope);
	if (!list || ['0', 'no', 'false'].includes(region.attributes['envelope-active'] ?? envelope?.attributes.active ?? '')) return [];
	if (!['Linear', 'Discrete', undefined].includes(list.attributes['interpolation-style'])) issues.push(timelineImportIssue('ardour', 'envelope-interpolation-converted', 'The region envelope retains its control points with linear interpolation.', 'converted'));
	let clamped = false;
	const result = interchangeClipEnvelope(ardourAutomationPoints(list, time, sampleRate, origin), durationFrames, value => value, {
		onClamped: () => { clamped = true; },
		onCapacity: () => { issues.push(timelineImportIssue('ardour', 'envelope-capacity-omitted', 'A region envelope exceeded the project point limit. Its audio cut and static gain are retained.')); },
	});
	if (clamped) issues.push(timelineImportIssue('ardour', 'envelope-gain-clamped', 'Region envelope gain is limited to the clip gain range.', 'converted'));
	return result;
}

export function ardourMixStrip(route: XmlElement, root: XmlElement, time: ArdourSessionTime, sampleRate: number,
	issues: TimelineInterchangeDocument['issues'][number][], outputPorts: ReturnType<typeof indexArdourOutputPorts>): ArdourMixStrip {
	const automation: TimelineInterchangeAutomation[] = [], effects: Readonly<Record<string, unknown>>[] = [], sends: NonNullable<TimelineInterchangeStrip['sends']>[number][] = [];
	const routeId = ardourRouteId(route) ?? '';
	const routeInactive = ['0', 'no', 'false'].includes(route.attributes.active ?? childElement(route, 'IO')?.attributes.active ?? '');
	const muteMaster = childElement(route, 'MuteMaster'), mutePoint = muteMaster?.attributes['mute-point'];
	const nativeMute = control(route, 'mute', 0) !== 0 || flag(route.attributes.muted) || flag(muteMaster?.attributes.muted);
	const processors = childElements(route, 'Processor');
	const curves = (node: XmlElement, parameter: TimelineInterchangeAutomation['parameter'], convert: (value: number) => number = value => value) => {
		const result: TimelineInterchangeAutomation[] = [];
		for (const list of walkXml(node)) {
			if (list.name !== 'AutomationList' || !childElement(list, 'events')?.text.trim()) continue;
			if (['Off', '0'].includes(list.attributes.state ?? '')) continue;
			try {
				const points = ardourAutomationPoints(list, time, sampleRate).map(point => ({ ...point, value: convert(point.value) }));
				result.push({ parameter, points });
				if (!['Linear', 'Discrete', undefined].includes(list.attributes['interpolation-style'])) issues.push(timelineImportIssue('ardour', 'automation-interpolation-converted', 'Ardour curved interpolation retains its points with linear interpolation.', 'converted'));
			} catch (error) { issues.push(timelineImportIssue('ardour', 'automation-clock-unsupported', 'An unsupported automation clock was omitted.', 'omitted', { reason: String(error) })); }
		}
		return result;
	};
	const add = (node: XmlElement, parameter: TimelineInterchangeAutomation['parameter'], convert?: (value: number) => number) => {
		automation.push(...curves(node, parameter, convert));
	};
	const gainFactor = (node: XmlElement): ArdourGainFactor => {
		const lanes = curves(node, 'gain');
		if (lanes.length > 1) issues.push(timelineImportIssue('ardour', 'gain-automation-ambiguous',
			'An Ardour gain processor has several automation curves. Its saved static gain is retained.', 'omitted', { routeId }));
		return { gain: control(node, 'gaincontrol', 1), points: lanes.length === 1 ? lanes[0]!.points : [] };
	};
	const addGainCurve = (parameter: 'gain' | Readonly<{ sendId: string }>, factors: readonly ArdourGainFactor[]) => {
		const animated = factors.filter(factor => factor.points.length > 0);
		if (!animated.length) return;
		try {
			const staticGain = factors.filter(factor => !factor.points.length).reduce((gain, factor) => gain * factor.gain, 1);
			const points = animated.length === 1 ? animated[0]!.points.map(point => ({ ...point, value: point.value * staticGain }))
				: composeArdourGainCurves([{ gain: staticGain, points: [] }, ...animated]);
			if (points?.length) automation.push({ parameter, points });
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			issues.push(timelineImportIssue('ardour', 'combined-gain-automation-omitted',
				'The combined Ardour gain curve exceeds the supported range or point budget. The saved static gain is retained.', 'omitted',
				{ routeId, parameter, reason: error.message }));
		}
	};
	const gainProcessors = processors.filter(node => ['amp', 'trim'].includes(node.attributes.type ?? '')
		&& !['0', 'no', 'false'].includes(node.attributes.active ?? ''));
	const ioGain = childElement(route, 'IO')?.attributes.gain;
	const legacyGain = ioGain === undefined ? 1 : finite(ioGain);
	const stripGains = new Map(gainProcessors.map(processor => [processor, gainFactor(processor)] as const));
	addGainCurve('gain', [{ gain: legacyGain, points: [] }, ...stripGains.values()]);
	const pannable = childElement(route, 'Pannable');
	const mainOut = processors.find(node => node.attributes.type === 'main-outs');
	const panBypassed = flag(mainOut && childElement(mainOut, 'PannerShell')?.attributes.bypassed);
	const io = childElement(route, 'IO');
	const oldPanners = io ? childElements(childElement(io, 'Panner') ?? io, 'StreamPanner') : [];
	if (pannable && !panBypassed) for (const child of pannable.children) {
		if (child.name === 'Automation') { for (const list of childElements(child, 'AutomationList')) {
			if (list.attributes['automation-id'] === 'pan-azimuth') add(list, 'pan', value => value * 2 - 1);
		} } else if (child.name === 'Controllable' && child.attributes.name === 'pan-azimuth') add(child, 'pan', value => value * 2 - 1);
	}
	for (const child of route.children) {
		if (child.name === 'Automation' && !routeInactive) for (const list of childElements(child, 'AutomationList')) {
			if (list.attributes['automation-id'] === 'mute') add(list, 'mute');
		}
		if (!routeInactive && child.name === 'Controllable' && child.attributes.name === 'mute') add(child, 'mute');
	}
	const muteAutomation = automation.filter(lane => lane.parameter === 'mute');
	let position: 'pre-fader' | 'post-fader' = 'pre-fader';
	for (const [index, processor] of processors.entries()) {
		const type = processor.attributes.type ?? '';
		if (type === 'amp') position = 'post-fader';
		if (['intsend', 'send'].includes(type)) {
			const target = processor.attributes['send-to'] ?? processor.attributes.sendtoroute;
			if (!target) { issues.push(timelineImportIssue('ardour', 'external-send-omitted', 'A hardware send has no internal destination.')); continue; }
			const id = `${routeId}:send:${index}`;
			const amp = childElement(processor, 'Amplifier') ?? processor;
			const prefix = position === 'pre-fader' ? gainProcessors.filter(node => processors.indexOf(node) < index) : [];
			const factors = [gainFactor(amp), ...prefix.map(node => stripGains.get(node)!),
				...ardourSendMuteFactor(mutePoint, position, nativeMute, muteAutomation, routeInactive)];
			sends.push({ id, target, level: factors.reduce((gain, factor) => gain * factor.gain, 1), enabled: processor.attributes.active !== '0', position });
			addGainCurve({ sendId: id }, factors);
		} else if (!['amp', 'trim', 'meter', 'main-outs', 'diskreader', 'diskwriter', 'intreturn', 'capture'].includes(type)) {
			effects.push(interchangeMissingEffect('ardour', `${routeId}:processor:${index}`, processor.attributes.name ?? type, processor, processor.attributes.active !== '0'));
			issues.push(timelineImportIssue('ardour', 'effect-state-preserved', 'An Ardour processor retains its parameters, automation and serialized state as a bypassed rack entry.', 'converted'));
		}
	}
	const outputs = childElements(route, 'IO').filter(node => node.attributes.direction === 'Output');
	const connections = outputs.flatMap(io => [...walkXml(io)].filter(node => node.name === 'Connection').map(node => node.attributes.other ?? '').filter(Boolean));
	const destinations = new Set(connections.map(connection => connection.split('/')[0]!));
	let output: string | null | undefined = outputs.length > 0 && connections.length === 0 ? null : undefined;
	let outputPortMap: TimelineInterchangeStrip['outputPortMap'];
	if (destinations.size === 1) {
		const name = [...destinations][0]!;
		const targets = childElements(childElement(root, 'Routes') ?? root, 'Route').filter(node => (node.attributes.name ?? '') === name);
		const target = targets.at(-1);
		if (target) {
			if (!ardourRouteHasFlag(target, 'MasterOut')) output = ardourRouteId(target);
			if (targets.length === 1) outputPortMap = outputPorts.readOutputPortMap(route, target);
		} else if (!name.startsWith('system:')) issues.push(timelineImportIssue('ardour', 'output-routing-converted', 'An external output is routed to the main output.', 'converted'));
	} else if (destinations.size > 1) issues.push(timelineImportIssue('ardour', 'output-fanout-converted', 'Several output destinations are replaced by main output.', 'converted'));
	else if (output === null) outputPortMap = outputPorts.readInputOnlyOutputPortMap(route);
	const strip = { gain: [...stripGains.values()].reduce((gain, factor) => gain * factor.gain, legacyGain),
		pan: panBypassed ? 0 : control(pannable ?? route, 'pan-azimuth', oldPanners.length === 1 ? finite(oldPanners[0]!.attributes.x ?? '.5') : .5) * 2 - 1,
		mute: nativeMute || routeInactive,
		solo: control(route, 'solo', 0) !== 0 || flag(route.attributes['self-solo'] ?? route.attributes.soloed),
		effects, automation, sends, opaqueExtensions: { 'soundscaper.interchange-mix': { format: 'ardour', route } }, ...(output === undefined ? {} : { output }), ...(outputPortMap ? { outputPortMap } : {}) };
	if (mutePoint !== undefined && (nativeMute || muteAutomation.length)) issues.push(timelineImportIssue('ardour', 'mute-points-converted',
		'The saved main and send mute points become destination gates; an independent main gate uses an auxiliary strip when needed.', 'converted'));
	return projectArdourMuteRouting(strip, routeId, route.attributes.name ?? '', mutePoint, nativeMute, muteAutomation, routeInactive, ardourRouteHasFlag(route, 'MasterOut'));
}

function flag(value: string | undefined): boolean { return ['1', 'yes', 'true'].includes(value ?? ''); }

function finite(value: string | undefined): number {
	if (value === undefined || !value.trim() || !Number.isFinite(Number(value))) throw new RangeError('Invalid Ardour automation value.');
	return Number(value);
}
function control(node: XmlElement, name: string, fallback: number): number {
	const value = childElements(node, 'Controllable').find(child => child.attributes.name === name)?.attributes.value;
	return value === undefined ? fallback : finite(value);
}
