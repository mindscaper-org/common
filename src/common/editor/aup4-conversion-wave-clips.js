/* SPDX-License-Identifier: AGPL-3.0-only */

// Turning Audacity's per-channel wave tracks back into the browser's clips. A
// stereo track is two sibling wave tracks whose clips have to be matched by
// timeline position rather than by order, their rates reconciled, and any clip
// Audacity 4 no longer supports counted rather than silently dropped.

import {
	audacityXmlAttribute,
	audacityXmlChildren,
} from './audacity-binary-xml.js';
import { readAup4ClipStretch } from './aup4-clip-timing.ts';
import { aup4ClipFadesMatch } from './aup4-clip-fades.ts';
import { createStreamingWindowedSincResampler } from './resample.js';
import { addAup4CompatibilityItem } from './aup4-profile.js';
import { scaleSampleFrame, secondsToSampleFrame } from './timeline-time.ts';
import { readPitchAndSpeedPreset } from './aup4-conversion-settings.js';
import {
	finite,
	nonNegative,
	nonNegativeInteger,
	positiveRate,
	warn,
} from './aup4-conversion-values.js';

export function* planWaveTracks(nodes, projectRate, projectTempo, state) {
	let trackIndex = 0;
	for (let index = 0; index < nodes.length; index += 1) {
		const first = nodes[index];
		const linked = Number(audacityXmlAttribute(first, 'linked', 0)) !== 0;
		const channel = Number(audacityXmlAttribute(first, 'channel', 0));
		const nextChannel = Number(audacityXmlAttribute(nodes[index + 1], 'channel', -1));
		const trackRate = positiveRate(audacityXmlAttribute(first, 'rate', projectRate));
		if (linked && nodes[index + 1] && channel === 0 && nextChannel === 1) {
			const group = [first, nodes[++index]];
			const channelRates = [trackRate, positiveRate(audacityXmlAttribute(group[1], 'rate', trackRate))];
			const { rows, clipsByChannel, independentEdits, padded } = alignWaveClips(group, channelRates, projectTempo, projectRate);
			if (independentEdits || padded) {
				const message = independentEdits
					? 'Linked channels had independent clip edits and were imported as separate tracks.'
					: 'Linked channels had mismatched clip timelines. Absent channel regions were replaced with silence.';
				warn(state, `Track ${trackIndex + 1}. ${message}`);
				addAup4CompatibilityItem(state.compatibilityReport, {
					code: 'LINKED_CHANNEL_MISMATCH',
					severity: 'warning',
					disposition: 'converted',
					scope: { kind: 'track', trackIndex },
					data: { reason: independentEdits ? 'independent-clip-edits' : 'silence-padding',
						leaderClipCount: clipsByChannel[0].length, followerClipCount: clipsByChannel[1].length },
					message,
				});
			}
			if (independentEdits) {
				for (const [channelIndex, node] of group.entries()) {
					yield { group: [node], channelRates: [channelRates[channelIndex]],
						rows: clipsByChannel[channelIndex].map((clip) => [clip]), trackIndex: trackIndex++ };
				}
			} else yield { group, channelRates, rows, trackIndex: trackIndex++ };
			continue;
		}
		if (linked) {
			warn(state, `Audacity wave track ${trackIndex + 1} declares a linked channel without a matching follower and was imported separately.`);
			addAup4CompatibilityItem(state.compatibilityReport, {
				code: 'LINKED_CHANNEL_MISMATCH',
				severity: 'warning',
				disposition: 'converted',
				scope: { kind: 'track', trackIndex },
				data: { reason: 'missing-follower', channel, nextChannel },
			});
		}
		yield { group: [first], channelRates: [trackRate],
			rows: audacityXmlChildren(first, 'waveclip').map((clip) => [clip]), trackIndex: trackIndex++ };
	}
}

export function alignWaveClips(group, channelRates, projectTempo, projectRate) {
	const clipsByChannel = group.map((node) => audacityXmlChildren(node, 'waveclip'));
	const rows = clipsByChannel[0].map((node) => [node, null]);
	const leaderTimelines = clipsByChannel[0].map((node) => waveClipTimeline(node, channelRates[0], projectTempo));
	const unmatchedLeaderIndexes = new Set(rows.map((_row, index) => index));
	let independentEdits = false;
	let padded = clipsByChannel[0].length !== clipsByChannel[1].length;
	for (const follower of clipsByChannel[1]) {
		const followerTimeline = waveClipTimeline(follower, channelRates[1], projectTempo);
		const candidates = [...unmatchedLeaderIndexes]
			.filter((index) => clipStartsAlign(leaderTimelines[index], followerTimeline))
			.sort((left, right) => (
				Math.abs(leaderTimelines[left].duration - followerTimeline.duration)
				- Math.abs(leaderTimelines[right].duration - followerTimeline.duration)
			));
		const rowIndex = candidates[0];
		if (rowIndex == null) {
			rows.push([null, follower]);
			padded = true;
		} else {
			unmatchedLeaderIndexes.delete(rowIndex);
			rows[rowIndex][1] = follower;
			const leaderTimeline = leaderTimelines[rowIndex];
			const tolerance = clipTimelineTolerance(leaderTimeline, followerTimeline);
			if (Math.abs(leaderTimeline.duration - followerTimeline.duration) > tolerance) padded = true;
			if (secondsToSampleFrame(leaderTimeline.start, projectRate) !== secondsToSampleFrame(followerTimeline.start, projectRate)
				|| waveClipSemanticKey(rows[rowIndex][0], projectTempo) !== waveClipSemanticKey(follower, projectTempo)
				|| !aup4ClipFadesMatch(rows[rowIndex][0], follower)) {
				independentEdits = true;
			}
		}
	}
	// Unpaired clips on two populated channels must play independently of the
	// editor's automatic crossfades between clips on the same track.
	if (clipsByChannel.every((clips) => clips.length) && rows.some((row) => row.includes(null))) independentEdits = true;
	return { rows, clipsByChannel, independentEdits, padded };
}

function waveClipTimeline(node, rate, projectTempo) {
	const sequence = audacityXmlChildren(node, 'sequence')[0];
	const { stretchRatio } = readAup4ClipStretch(node, projectTempo);
	const trimLeft = nonNegative(audacityXmlAttribute(node, 'trimLeft', 0));
	const trimRight = nonNegative(audacityXmlAttribute(node, 'trimRight', 0));
	const sampleCount = nonNegativeInteger(audacityXmlAttribute(sequence, 'numsamples', 0), 0);
	return {
		rate,
		start: finite(audacityXmlAttribute(node, 'offset', 0), 0) + trimLeft,
		duration: Math.max(0, sampleCount * stretchRatio / rate - trimLeft - trimRight),
	};
}

function clipStartsAlign(left, right) {
	return Math.abs(left.start - right.start) <= clipTimelineTolerance(left, right);
}

function clipTimelineTolerance(left, right) {
	return Math.max(1 / left.rate, 1 / right.rate) * 1.5 + 1e-9;
}

function waveClipSemanticKey(node, projectTempo) {
	const stretch = readAup4ClipStretch(node, projectTempo);
	return JSON.stringify([
		String(audacityXmlAttribute(node, 'name', '')),
		finite(audacityXmlAttribute(node, 'trimLeft', 0), 0),
		finite(audacityXmlAttribute(node, 'trimRight', 0), 0),
		stretch.storedStretchRatio,
		stretch.clipTempo,
		stretch.rawAudioTempo,
		finite(audacityXmlAttribute(node, 'centShift', 0), 0),
		readPitchAndSpeedPreset(node),
		stretch.stretchToTempo,
		String(audacityXmlAttribute(node, 'groupId', -1)),
		String(audacityXmlAttribute(node, 'colorindex', audacityXmlAttribute(node, 'color', 'auto'))),
		audacityXmlChildren(node, 'envelope')[0] || null,
	]);
}

export function countWaveBlocks(root) {
	let count = 0;
	for (const track of audacityXmlChildren(root, 'wavetrack')) for (const clip of audacityXmlChildren(track, 'waveclip')) {
		for (const sequence of audacityXmlChildren(clip, 'sequence')) count += audacityXmlChildren(sequence, 'waveblock').length;
	}
	return count;
}

export function countUnsupportedWaveClips(root) {
	let count = 0;
	const visit = (node, parent = null) => {
		if (node?.name === 'waveclip' && parent?.name !== 'wavetrack') count += 1;
		for (const child of audacityXmlChildren(node)) visit(child, node);
	};
	visit(root);
	return count;
}
export function resampleMono(input, inputRate, outputRate) {
	if (!input.length || inputRate === outputRate) return input;
	const outputFrames = Math.max(1, scaleSampleFrame(input.length, inputRate, outputRate));
	const resampler = createStreamingWindowedSincResampler(inputRate, outputRate, 1);
	const head = resampler.push([input])[0];
	const tail = resampler.finish(outputFrames)[0];
	const output = new Float32Array(head.length + tail.length);
	output.set(head);
	output.set(tail, head.length);
	return output.length === outputFrames ? output : output.slice(0, outputFrames);
}
