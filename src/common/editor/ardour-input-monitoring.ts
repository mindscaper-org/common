/* SPDX-License-Identifier: AGPL-3.0-only */

import { ardourRouteHasFlag } from './ardour-route-flags.ts';
import { childElement, childElements, walkXml, type XmlElement } from './dawproject-xml.ts';

/** Fixed input monitoring on a real empty playlist can be a summing receiver. */
export function isArdourEmptyInputMonitor(route: XmlElement, playlistsById: ReadonlyMap<string, XmlElement>): boolean {
	if (route.attributes['default-type'] !== 'audio' || ardourRouteHasFlag(route, 'MasterOut') || ardourRouteHasFlag(route, 'MonitorOut')) return false;
	const playlistId = route.attributes['audio-playlist'];
	const playlist = playlistId ? playlistsById.get(playlistId) : undefined;
	if (playlist?.attributes.type !== 'audio' || childElements(playlist, 'Region').length) return false;
	const controls = childElements(route, 'Controllable').filter(child => child.attributes.name === 'monitor');
	const monitor = controls[0];
	if (controls.length !== 1 || monitor?.attributes.monitoring !== 'MonitorInput') return false;
	for (const node of walkXml(monitor)) {
		if ((node.name === 'masters' && node.children.length) || hasActiveAutomation(node)) return false;
	}
	return ![...walkXml(route)].some(node => (node.name === 'Trigger' && node.attributes.region !== undefined)
		|| (node.attributes['automation-id'] === 'monitor' && hasActiveAutomation(node)));
}

function hasActiveAutomation(node: XmlElement): boolean {
	return node.name === 'AutomationList' && !['Off', '0'].includes(node.attributes.state ?? '') && Boolean(childElement(node, 'events')?.text.trim());
}
