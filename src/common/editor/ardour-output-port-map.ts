/* SPDX-License-Identifier: AGPL-3.0-only */

import { ardourRouteHasFlag } from './ardour-route-flags.ts';
import { childElement, childElements, type XmlElement } from './dawproject-xml.ts';
import type { TimelineInterchangeOutputPortMap } from './timeline-interchange-types.ts';

interface InputPort {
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
export function indexArdourOutputPorts(routes: readonly XmlElement[], playlists: readonly XmlElement[]) {
	const inputsByName = new Map<string, InputPort | null>();
	const inputsBySource = new Map<string, InputPort[]>();
	const outputNames = new Set<string>();
	const repeatedOutputNames = new Set<string>();
	const routesByName = new Map<string, XmlElement[]>();
	const targetInputs = new Map<XmlElement, Readonly<{ target: string | null; index: ReadonlyMap<XmlElement, number> }>>();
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
		const inputs = id && !ardourRouteHasFlag(route, 'MonitorOut') && (master || !isTrack) ? namedAudioPorts(route, 'Input') : undefined;
		if (id && inputs) targetInputs.set(route, { target: master ? null : id, index: new Map(inputs.map((port, index) => [port, index])) });
		for (const io of childElements(route, 'IO')) indexIO(route, io);
	}
	return { readOutputPortMap, routesNamed: (name: string): readonly XmlElement[] => routesByName.get(name) ?? [] };

	function indexIO(route: XmlElement, io: XmlElement): void {
		for (const port of childElements(io, 'Port')) {
			const name = port.attributes.name;
			if (io.attributes.direction === 'Input') {
				const entry = { route, port };
				if (name) inputsByName.set(name, inputsByName.has(name) ? null : entry);
				for (const connection of childElements(port, 'Connection')) {
					const source = connection.attributes.other;
					if (!source) continue;
					const inputs = inputsBySource.get(source) ?? [];
					inputs.push(entry);
					inputsBySource.set(source, inputs);
				}
			} else if (io.attributes.direction === 'Output' && name) {
				if (outputNames.has(name)) repeatedOutputNames.add(name);
				outputNames.add(name);
			}
		}
	}

	function readOutputPortMap(source: XmlElement): TimelineInterchangeOutputPortMap | undefined {
		const outputs = namedAudioPorts(source, 'Output');
		if (!outputs || ardourRouteHasFlag(source, 'MasterOut')) return undefined;
		const patches = new Map<XmlElement, TargetPatch>();
		for (const [sourceChannel, port] of outputs.entries()) {
			const name = port.attributes.name!;
			if (repeatedOutputNames.has(name) || port.children.some(child => child.name !== 'Connection')) return undefined;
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
