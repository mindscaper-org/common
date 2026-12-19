/* SPDX-License-Identifier: AGPL-3.0-only */

import { ardourRouteHasFlag } from './ardour-route-flags.ts';
import { isArdourEmptyInputMonitor } from './ardour-input-monitoring.ts';
import { childElement, childElements, type XmlElement } from './dawproject-xml.ts';
import type { TimelineInterchangeOutputPortMap } from './timeline-interchange-types.ts';

interface NamedPort {
	readonly route: XmlElement;
	readonly port: XmlElement;
}

interface TargetPatch {
	readonly target: string | null;
	readonly channelMap: number[];
	readonly inputIndex: ReadonlyMap<XmlElement, number>;
}

export function ardourRouteId(route: XmlElement): string | undefined {
	return route.attributes.id ?? childElement(route, 'IO')?.attributes.id;
}

/** Index input-side connections too, because Ardour may save each wire at either end. */
export function indexArdourOutputPorts(routes: readonly XmlElement[], playlists: readonly XmlElement[], playlistsById: ReadonlyMap<string, XmlElement>) {
	const inputsByName = new Map<string, NamedPort | null>();
	const outputsByName = new Map<string, NamedPort | null>();
	const inputsBySource = new Map<string, NamedPort[]>();
	const outputsByDestination = new Map<string, NamedPort[]>();
	const routesByName = new Map<string, XmlElement[]>();
	const targetInputs = new Map<XmlElement, Readonly<{ target: string | null; index: ReadonlyMap<XmlElement, number> }>>();
	const nativeIds = new Set(routes.map(ardourRouteId));
	const possibleReceivers = new Map<XmlElement, string>();
	const receiverIds = new Set<string>();
	const computedPatches = new Map<XmlElement, TimelineInterchangeOutputPortMap | undefined>();
	const playlistRouteIds = new Set(playlists.map(playlist => playlist.attributes['orig-track-id']).filter(Boolean));
	const playlistNames = new Set(playlists.map(playlist => playlist.attributes.name).filter(Boolean));
	for (const route of routes) {
		const routeName = route.attributes.name ?? '';
		const named = routesByName.get(routeName) ?? [];
		named.push(route);
		routesByName.set(routeName, named);
		const id = ardourRouteId(route);
		const master = ardourRouteHasFlag(route, 'MasterOut');
		const isTrack = route.attributes['default-type'] === 'midi' || route.attributes['audio-playlist']
			|| route.attributes['diskstream-id'] || childElement(route, 'Diskstream') || (id && playlistRouteIds.has(id)) || playlistNames.has(routeName);
		const monitor = Boolean(isTrack && routeName && isArdourEmptyInputMonitor(route, playlistsById));
		const inputs = id && !ardourRouteHasFlag(route, 'MonitorOut') && (master || !isTrack || monitor) ? namedAudioPorts(route, 'Input') : undefined;
		if (id && inputs && (!monitor || (inputs.length === 2 && namedAudioPorts(route, 'Output')?.length === 2))) {
			let target = master ? null : id;
			if (monitor) {
				target = `${id}:input-monitor`;
				while (nativeIds.has(target) || receiverIds.has(target)) target += ':';
				possibleReceivers.set(route, target);
				receiverIds.add(target);
			}
			targetInputs.set(route, { target, index: new Map(inputs.map((port, index) => [port, index])) });
		}
		for (const io of childElements(route, 'IO')) indexIO(route, io);
	}
	const receivers = new Map([...possibleReceivers].filter(([route, target]) => canRestoreInputMonitor(route, target)));
	const omittedReceivers = new Set([...possibleReceivers].filter(([route]) => !receivers.has(route)).map(([, target]) => target));
	return {
		inputMonitorReceiver: (route: XmlElement) => receivers.get(route),
		readOutputPortMap: (route: XmlElement) => {
			const patch = readOutputPortMap(route);
			return patch?.assignments.some(({ target }) => target !== null && omittedReceivers.has(target)) ? undefined : patch;
		},
		routesNamed: (name: string): readonly XmlElement[] => routesByName.get(name) ?? [],
	};

	function indexIO(route: XmlElement, io: XmlElement): void {
		const input = io.attributes.direction === 'Input';
		if (!input && io.attributes.direction !== 'Output') return;
		const names = input ? inputsByName : outputsByName;
		const connections = input ? inputsBySource : outputsByDestination;
		for (const port of childElements(io, 'Port')) {
			const name = port.attributes.name;
			const entry = { route, port };
			if (name) names.set(name, names.has(name) ? null : entry);
			for (const connection of childElements(port, 'Connection')) {
				const other = connection.attributes.other;
				if (!other) continue;
				const linked = connections.get(other) ?? [];
				linked.push(entry);
				connections.set(other, linked);
			}
		}
	}

	function readOutputPortMap(source: XmlElement): TimelineInterchangeOutputPortMap | undefined {
		if (!computedPatches.has(source)) computedPatches.set(source, computeOutputPortMap(source));
		return computedPatches.get(source);
	}

	function canRestoreInputMonitor(route: XmlElement, target: string): boolean {
		if (routesByName.get(route.attributes.name ?? '')?.length !== 1) return false;
		const sources = new Set<XmlElement>();
		for (const port of targetInputs.get(route)!.index.keys()) {
			const name = port.attributes.name!;
			if (!inputsByName.get(name) || port.children.some(child => child.name !== 'Connection')) return false;
			const connected = [...port.children.map(child => outputsByName.get(child.attributes.other ?? '')), ...(outputsByDestination.get(name) ?? [])];
			for (const source of connected) {
				if (!source || !outputsByName.get(source.port.attributes.name ?? '') || possibleReceivers.has(source.route)) return false;
				sources.add(source.route);
			}
		}
		if (!sources.size) return false;
		const outputs = namedAudioPorts(route, 'Output')!;
		const downstream = readOutputPortMap(route);
		const upstreamIds = new Set([...sources].map(ardourRouteId));
		if (downstream ? downstream.assignments.some(({ target }) => target !== null && (receiverIds.has(target) || upstreamIds.has(target)))
			: outputs.some(port => port.children.length || inputsBySource.has(port.attributes.name!))) return false;
		return [...sources].every(source => {
			const patch = readOutputPortMap(source);
			return patch?.assignments.some(assignment => assignment.target === target)
				&& !patch.assignments.some(assignment => assignment.target !== target && assignment.target !== null && receiverIds.has(assignment.target));
		});
	}

	function computeOutputPortMap(source: XmlElement): TimelineInterchangeOutputPortMap | undefined {
		const outputs = namedAudioPorts(source, 'Output');
		if (!outputs || ardourRouteHasFlag(source, 'MasterOut') || ardourRouteHasFlag(source, 'MonitorOut')) return undefined;
		const patches = new Map<XmlElement, TargetPatch>();
		for (const [sourceChannel, port] of outputs.entries()) {
			const name = port.attributes.name!;
			if (!outputsByName.get(name) || port.children.some(child => child.name !== 'Connection')) return undefined;
			const inputPorts = [...port.children.map(child => inputsByName.get(child.attributes.other ?? '')), ...(inputsBySource.get(name) ?? [])];
			for (const input of inputPorts) {
				if (!input || input.route === source || !inputsByName.get(input.port.attributes.name ?? '')) return undefined;
				let patch = patches.get(input.route);
				if (!patch) {
					const target = targetInputs.get(input.route);
					if (!target) return undefined;
					patch = { target: target.target, channelMap: new Array<number>(target.index.size).fill(-1), inputIndex: target.index };
					patches.set(input.route, patch);
				}
				const destinationChannel = patch.inputIndex.get(input.port);
				if (destinationChannel === undefined || (patch.channelMap[destinationChannel] !== -1 && patch.channelMap[destinationChannel] !== sourceChannel)) return undefined;
				patch.channelMap[destinationChannel] = sourceChannel;
			}
		}
		const assignments = [...patches.values()].map(({ target, channelMap }) => ({ target, channelMap }));
		if (!assignments.length || new Set(assignments.map(assignment => assignment.target)).size !== assignments.length) return undefined;
		return { sourceChannels: outputs.length, assignments };
	}
}

function namedAudioPorts(route: XmlElement, direction: 'Input' | 'Output'): readonly XmlElement[] | undefined {
	const io = childElements(route, 'IO').filter(node => node.attributes.direction === direction);
	const ports = io[0]?.children;
	return io.length === 1 && ports?.length && ports.every(port => port.name === 'Port' && port.attributes.type === 'audio' && port.attributes.name)
		? ports : undefined;
}
