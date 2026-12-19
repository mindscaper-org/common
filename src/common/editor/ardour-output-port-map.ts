/* SPDX-License-Identifier: AGPL-3.0-only */

import { ardourRouteHasFlag } from './ardour-route-flags.ts';
import { childElement, childElements, type XmlElement } from './dawproject-xml.ts';
import type { TimelineInterchangeStrip } from './timeline-interchange-types.ts';

interface InputPort {
	readonly route: XmlElement;
	readonly port: XmlElement;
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
	const playlistRouteIds = new Set(playlists.map(playlist => playlist.attributes['orig-track-id']).filter(Boolean));
	const playlistNames = new Set(playlists.map(playlist => playlist.attributes.name).filter(Boolean));
	for (const route of routes) for (const io of childElements(route, 'IO')) {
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
	return { readOutputPortMap, readInputOnlyOutputPortMap };

	function readInputOnlyOutputPortMap(source: XmlElement): TimelineInterchangeStrip['outputPortMap'] {
		const outputs = namedAudioPorts(source, 'Output');
		if (!outputs) return undefined;
		const targets = new Set(outputs.flatMap(port => (inputsBySource.get(port.attributes.name!) ?? []).map(input => input.route)));
		const [target] = targets;
		const targetId = target && ardourRouteId(target);
		if (!target || !targetId || targets.size !== 1) return undefined;
		const patch = readOutputPortMap(source, target);
		return patch && { ...patch, inputOnlyTarget: ardourRouteHasFlag(target, 'MasterOut') ? null : targetId };
	}

	function readOutputPortMap(source: XmlElement, target: XmlElement): TimelineInterchangeStrip['outputPortMap'] {
		const targetId = ardourRouteId(target);
		if (!targetId || source === target || ardourRouteHasFlag(target, 'MonitorOut')) return undefined;
		if (!ardourRouteHasFlag(target, 'MasterOut') && (target.attributes['default-type'] === 'midi'
			|| target.attributes['audio-playlist'] || target.attributes['diskstream-id'] || childElement(target, 'Diskstream')
			|| playlistRouteIds.has(targetId) || playlistNames.has(target.attributes.name))) return undefined;
		const outputs = namedAudioPorts(source, 'Output'), inputs = namedAudioPorts(target, 'Input');
		if (!outputs || !inputs) return undefined;
		const inputIndex = new Map(inputs.map((port, index) => [port, index]));
		const channelMap = inputs.map(() => -1);
		for (const [sourceChannel, port] of outputs.entries()) {
			const name = port.attributes.name!;
			if (repeatedOutputNames.has(name) || port.children.some(child => child.name !== 'Connection')) return undefined;
			const inputPorts = [...port.children.map(child => inputsByName.get(child.attributes.other ?? '')), ...(inputsBySource.get(name) ?? [])];
			for (const input of inputPorts) {
				if (!input || input.route !== target || !inputsByName.get(input.port.attributes.name ?? '')) return undefined;
				const destinationChannel = inputIndex.get(input.port);
				if (destinationChannel === undefined || (channelMap[destinationChannel] !== -1 && channelMap[destinationChannel] !== sourceChannel)) return undefined;
				channelMap[destinationChannel] = sourceChannel;
			}
		}
		return channelMap.some(channel => channel >= 0) ? { sourceChannels: outputs.length, channelMap } : undefined;
	}
}

function namedAudioPorts(route: XmlElement, direction: 'Input' | 'Output'): readonly XmlElement[] | undefined {
	const io = childElements(route, 'IO').filter(node => node.attributes.direction === direction);
	const ports = io[0]?.children;
	return io.length === 1 && ports?.length && ports.every(port => port.name === 'Port' && port.attributes.type === 'audio' && port.attributes.name)
		? ports : undefined;
}
