/* SPDX-License-Identifier: AGPL-3.0-only */

import { ardourSession } from './native-daw-import-fixtures.ts';

const sourceNames = ['Dialogue/audio_out 1', 'Dialogue/audio_out 2'] as const;
export const FANOUT_BUSES = [{ name: 'Return A', map: [1, 0], gain: .25 },
	{ name: 'Return B', map: [0, -1], gain: .5 }] as const;
export const FANOUT_SOURCE_PCM = [.125, .375] as const;

interface Case {
	readonly name: string;
	readonly sourceSolo?: boolean;
	readonly sourceMute?: boolean;
	readonly firstReturnMute?: boolean;
	readonly firstReturnSolo?: boolean;
	readonly independentSend?: boolean;
	readonly inputOnly?: boolean;
	readonly ambiguous?: boolean;
	readonly external?: boolean;
	readonly narrowReturn?: boolean;
	readonly pcm: readonly [number, number];
}

const [left, right] = FANOUT_SOURCE_PCM.map(sample => sample * .75 * .5) as [number, number];
const firstReturn = [right * .25, left * .25] as const;
const secondReturn = [left * .5, 0] as const;
const both = [firstReturn[0] + secondReturn[0], firstReturn[1]] as const;
export const FANOUT_CASES: readonly Case[] = [
	{ name: 'both returns', pcm: both },
	{ name: 'both returns saved on their inputs', inputOnly: true, pcm: both },
	{ name: 'source solo', sourceSolo: true, pcm: both },
	{ name: 'first return solo', firstReturnSolo: true, pcm: firstReturn },
	{ name: 'first return mute', firstReturnMute: true, pcm: secondReturn },
	{ name: 'source mute', sourceMute: true, pcm: [0, 0] },
	{ name: 'main-only mute with post-fader cue', independentSend: true, pcm: [left, right] },
];
export const FANOUT_FALLBACK_CASES: readonly Case[] = [
	{ name: 'several source ports on one destination input', ambiguous: true, pcm: [left, right] },
	{ name: 'mixed internal and external destinations', external: true, pcm: [left, right] },
	{ name: 'one declared return width disagrees with the mixer', narrowReturn: true, pcm: [left, right] },
];

export function ardourOutputFanoutSession(settings: Case): string {
	const names = FANOUT_BUSES.map(({ name }) => [`${name}/audio_in 1`, `${name}/audio_in 2`]);
	const wire = (other: string) => `<Connection other="${other}"/>`;
	const outPorts = sourceNames.map((name, source) => {
		const links = FANOUT_BUSES.flatMap(({ map }, bus) => map.flatMap((channel, input) => channel === source ? [names[bus]![input]!] : []));
		if (source === 0 && settings.ambiguous) links.push(names[0]![0]!);
		const external = source === 1 && settings.external ? `<ExtConnection for="JACK">${wire('ExternalClient/in')}</ExtConnection>` : '';
		return `<Port name="${name}" type="audio">${settings.inputOnly ? '' : links.map(wire).join('')}${external}</Port>`;
	}).join('');
	const busState = FANOUT_BUSES.map(({ name, map, gain }, index) => {
		const declared = index === 1 && settings.narrowReturn ? map.slice(0, 1) : map;
		const ports = declared.map((source, input) => `<Port name="${names[index]![input]}" type="audio">${source === -1 ? '' : wire(sourceNames[source])}
			${index === 0 && input === 0 && settings.ambiguous ? wire(sourceNames[0]) : ''}</Port>`).join('');
		return `<Route id="${99 + index}" name="${name}" default-type="audio"><IO direction="Input">${ports}</IO>
			<Controllable name="mute" value="${index === 0 && settings.firstReturnMute ? 1 : 0}"/>
			<Controllable name="solo" value="${index === 0 && settings.firstReturnSolo ? 1 : 0}"/>
			<Processor type="amp"><Controllable name="gaincontrol" value="${gain}"/></Processor></Route>`;
	}).join('');
	const send = settings.independentSend ? `<MuteMaster mute-point="Main" muted="1"/>
		<Processor type="intsend" active="1" send-to="101"><Amplifier><Controllable name="gaincontrol" value="1"/></Amplifier></Processor>` : '';
	return ardourSession(true).replace('name="solo" value="1"', `name="solo" value="${settings.sourceSolo ? 1 : 0}"`)
		.replace('name="mute" value="0"', `name="mute" value="${settings.sourceMute ? 1 : 0}"`)
		.replace('name="pan-azimuth" value="0.25"', 'name="pan-azimuth" value="0.5"')
		.replace('</Sources>', '<Source id="11" name="voice.wav" type="audio" channel="1"/></Sources>')
		.replace('source-0="10" channels="1"', 'source-0="10" source-1="11" channels="2"')
		.replace('</Pannable></Route>', `</Pannable>${send}<IO direction="Output">${outPorts}</IO></Route>`)
		.replace('</Routes>', `${busState}${settings.independentSend ? '<Route id="101" name="Cue" default-type="audio"/>' : ''}</Routes>`);
}
