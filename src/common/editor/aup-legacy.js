import {
	LEGACY_AUP_XML_HARD_LIMITS,
	LegacyAupError,
	readLegacyAupXml,
} from './aup-legacy-xml.ts';
import {
	decodeAuBlockFile,
	inspectAuBlockFrameCount,
	LEGACY_AU_HEADER_BYTES,
	LEGACY_AUP_BLOCK_HARD_LIMITS,
	LegacyAupBlockBudget,
	resolveLegacyAupBlockLimits,
} from './aup-legacy-block-budget.ts';
import { legacyAupDataFileCustody } from './aup-legacy-file-custody.ts';
import { indexLegacyAupFiles, normalizedPath } from './aup-legacy-file-index.ts';
import { clamp as clampNumber } from '../foundation/number-clamp.ts';
import { finiteNumberOr } from '../foundation/scalar-admission.ts';

export {
	decodeAuBlockFile,
	LEGACY_AUP_BLOCK_HARD_LIMITS,
	LEGACY_AUP_XML_HARD_LIMITS,
	LegacyAupError,
};

async function planLegacyAupProject(projectFile, dataFiles, options, assertCurrent, recoverMissingAudio, managedOnly = false, flatIndex = null) {
	assertCurrent();
	const blockLimits = resolveLegacyAupBlockLimits(options.blockLimits);
	const root = await readLegacyAupXml(projectFile, options.parseLimits, options);
	assertCurrent();
	const project = root.name === 'project' ? root : findDescendant(root, 'project');
	if (!project) throw new LegacyAupError('The AUP file has no project element.', 'INVALID_PROJECT_XML');
	const budget = new LegacyAupBlockBudget(blockLimits);
	const files = flatIndex ?? indexLegacyAupFiles(dataFiles || [], projectFile, attribute(project, 'projname'), budget);
	const projectRate = positiveRate(attribute(project, 'rate', 44_100));
	const waveTracks = children(project, 'wavetrack');
	const missing = new Set();
	const missingAliases = new Set();
	let missingAudioSamples = 0;
	const aliasedFiles = new Map();
	const aliasMatches = new Map();
	let aliasReader;
	const referencedFiles = new Map();
	const physicalPlans = [];
	for (const [trackIndex, trackNode] of waveTracks.entries()) {
		const trackRate = positiveRate(attribute(trackNode, 'rate', projectRate));
		const clipPlans = [];
		for (const [clipIndex, clipNode] of legacyTrackClips(trackNode).entries()) {
			const sequence = children(clipNode, 'sequence')[0];
			if (!sequence) continue;
			const clipPlan = {
				clipIndex,
				clipNode,
				frameCount: 0,
				samples: null,
				trackRate,
			};
			for (const waveBlock of children(sequence, 'waveblock')) {
				const start = attribute(waveBlock, 'start', undefined);
				if (start !== undefined && nonNegativeInteger(start) !== clipPlan.frameCount) {
					throw new LegacyAupError('Legacy sequence block positions are not contiguous.', 'CORRUPT_BLOCK_FILE');
				}
				const silent = children(waveBlock, 'silentblockfile')[0];
				if (silent) {
					const length = positiveBlockLength(attribute(silent, 'len', undefined));
					budget.admitReference(length);
					clipPlan.frameCount = checkedFrameSum(clipPlan.frameCount, length);
					continue;
				}
				const block = children(waveBlock, 'simpleblockfile')[0];
				const alias = children(waveBlock, 'pcmaliasblockfile')[0];
				if (managedOnly && (alias || !block)) return null;
				if (alias) {
					aliasReader ??= await import('./aup-legacy-aliases.ts');
					assertCurrent();
					const range = aliasReader.readLegacyAliasRange(attribute(alias, 'aliasfile'), attribute(alias, 'aliasstart'),
						attribute(alias, 'aliaslen'), attribute(alias, 'aliaschannel'));
					budget.admitReference(range.frameCount);
					const destinationOffset = clipPlan.frameCount;
					clipPlan.frameCount = checkedFrameSum(clipPlan.frameCount, range.frameCount);
					const aliasPath = normalizedPath(range.filename);
					if (!aliasMatches.has(aliasPath)) aliasMatches.set(aliasPath, files.findAlias(range.filename));
					const file = aliasMatches.get(aliasPath);
					if (!file) {
						missingAliases.add(range.filename);
						missingAudioSamples += range.frameCount;
						continue;
					}
					const placements = aliasedFiles.get(file) ?? [];
					if (placements.length && normalizedPath(placements[0].filename) !== aliasPath) {
						throw new LegacyAupError(`Multiple Audacity aliases match the same selected audio file: ${file.name}.`,
							'AMBIGUOUS_ALIAS_FILE', { filenames: [placements[0].filename, range.filename] });
					}
					placements.push({ ...range, clipPlan, destinationOffset });
					aliasedFiles.set(file, placements);
					continue;
				}
				if (!block) continue;
				const filename = String(attribute(block, 'filename', '')).trim();
				const length = positiveBlockLength(attribute(block, 'len', undefined));
				budget.admitReference(length);
				const file = files.findBlock(filename);
				const destinationOffset = clipPlan.frameCount;
				clipPlan.frameCount = checkedFrameSum(clipPlan.frameCount, length);
				if (!file) {
					missing.add(filename);
					missingAudioSamples += length;
					continue;
				}
				let referenced = referencedFiles.get(file);
				if (!referenced) {
					referenced = { file, filename, placements: [] };
					referencedFiles.set(file, referenced);
				}
				referenced.placements.push({ clipPlan, destinationOffset, length, filename });
			}
			const declaredFrames = attribute(sequence, 'numsamples', undefined);
			if (declaredFrames !== undefined && nonNegativeInteger(declaredFrames) !== clipPlan.frameCount) {
				throw new LegacyAupError('Legacy sequence length does not match its audio blocks.', 'CORRUPT_BLOCK_FILE');
			}
			if (clipPlan.frameCount) {
				clipPlan.geometry = readLegacyClipGeometry(clipPlan);
				clipPlan.envelope = readLegacyAupEnvelope(clipNode, trackRate);
				clipPlans.push(clipPlan);
			}
		}
		physicalPlans.push({ clipPlans, trackIndex, trackNode, trackRate });
	}
	if (!recoverMissingAudio || (!referencedFiles.size && !aliasedFiles.size)) {
		if (missing.size) throw new LegacyAupError(`Missing legacy Audacity block files: ${[...missing].join(', ')}.`, 'MISSING_BLOCK_FILES', { filenames: [...missing] });
		if (missingAliases.size) throw new LegacyAupError(`Select the original audio files referenced by this Audacity project: ${[...missingAliases].join(', ')}.`,
			'MISSING_ALIAS_FILES', { filenames: [...missingAliases] });
	}
	for (const referenced of referencedFiles.values()) {
		referenced.declaredSize = referenced.file.size;
		budget.admitReferencedFile(referenced.filename, referenced.declaredSize);
	}
	const independentPairs = planLinkedTrackLayouts(physicalPlans, budget);
	return { project, files, blockLimits, budget, projectRate, missingAudioSamples, aliasedFiles, aliasReader, referencedFiles, physicalPlans, independentPairs };
}

/**
 * Parse an Audacity 1.x/2.x `.aup` XML project plus user-selected `_data`
 * files into the structured representation consumed by the legacy AUP converter.
 */
export async function decodeLegacyAupProject(projectFile, dataFiles, options = {}) {
	const assertCurrent = () => { options.signal?.throwIfAborted(); options.assertCurrent?.(); };
	const recoverMissingAudio = options.recoverMissingAudio === true;
	const { project, files, blockLimits, budget, projectRate, aliasedFiles, aliasReader, referencedFiles, physicalPlans, independentPairs,
		missingAudioSamples: plannedMissingAudioSamples } = await planLegacyAupProject(projectFile, dataFiles, options, assertCurrent, recoverMissingAudio);
	let missingAudioSamples = plannedMissingAudioSamples;
	const physicalTracks = physicalPlans.map(materializePhysicalTrack);
	const warnings = [];
	const tracks = linkLegacyAupTracks(physicalTracks, independentPairs, warnings);
	const totalBlocks = [...referencedFiles.values()].reduce((sum, entry) => sum + entry.placements.length, 0)
		+ [...aliasedFiles.values()].reduce((sum, placements) => sum + placements.length, 0);
	const corrupt = [];
	let readableSamples = 0;
	let completed = 0;
	const finishPlacement = (filename) => {
		completed += 1;
		options.onProgress?.({ progress: completed / totalBlocks, phase: 'reading-blocks', filename });
	};
	for (const { file, filename, declaredSize, placements } of referencedFiles.values()) {
		assertCurrent();
		let decoded;
		try {
			const buffer = await file.arrayBuffer();
			assertCurrent();
			if (!(buffer instanceof ArrayBuffer)) throw new TypeError(`${filename} did not return an ArrayBuffer.`);
			budget.assertActualFileSize(filename, declaredSize, buffer.byteLength);
			decoded = decodeAuBlockFile(new Uint8Array(buffer), blockLimits, { allowTruncatedPayload: recoverMissingAudio });
			if (!recoverMissingAudio && placements.some(({ length }) => decoded.length < length)) {
				throw new LegacyAupError(`${filename} is truncated.`, 'CORRUPT_BLOCK_FILE');
			}
		} catch (error) {
			assertCurrent();
			if (error?.name === 'AbortError') throw error;
			if (isBlockAdmissionError(error)) throw error;
			if (recoverMissingAudio && error instanceof LegacyAupError && error.code === 'CORRUPT_BLOCK_FILE') decoded = null;
			else {
				corrupt.push({ filename, code: error?.code || 'CORRUPT_BLOCK_FILE', message: error?.message || String(error) });
				continue;
			}
		}
		for (const placement of placements) {
			const samples = decoded?.subarray(0, placement.length);
			if (samples) placement.clipPlan.samples.set(samples, placement.destinationOffset);
			const copied = samples?.length ?? 0;
			readableSamples += copied;
			missingAudioSamples += placement.length - copied;
			finishPlacement(placement.filename);
		}
	}
	if (corrupt.length) throw new LegacyAupError(`Corrupt legacy Audacity block files: ${corrupt.map((entry) => entry.filename).join(', ')}.`, 'CORRUPT_BLOCK_FILES', { files: corrupt });
	for (const [file, placements] of aliasedFiles) {
		await aliasReader.readLegacyAliasPlacements(file, placements, {
			signal: options.signal, assertCurrent: options.assertCurrent, onPlacement: finishPlacement,
			admitReadBytes: bytes => budget.admitReadBytes(bytes, file.name),
		});
		for (const placement of placements) readableSamples += placement.frameCount;
	}
	assertCurrent();
	if (missingAudioSamples && !readableSamples) {
		throw new LegacyAupError('No readable legacy Audacity audio samples were found in the selected files.', 'CORRUPT_BLOCK_FILES');
	}
	for (const [index, trackNode] of children(project, 'labeltrack').entries()) tracks.push({
		type: 'label',
		selected: booleanAttribute(trackNode, 'isSelected', false),
		name: String(attribute(trackNode, 'name', `Labels ${index + 1}`)),
		labels: children(trackNode, 'label').map((label) => ({
			selected: booleanAttribute(label, 'isSelected', false),
			title: String(attribute(label, 'title', '')),
			startSeconds: finite(attribute(label, 't', 0)),
			endSeconds: finite(attribute(label, 't1', attribute(label, 't', 0))),
			opaqueExtensions: { legacyAupLabel: cloneNode(label) },
		})),
		opaqueExtensions: { legacyAupLabelTrack: cloneNode(trackNode) },
	});
	options.onProgress?.({ progress: 1, phase: 'complete' });
	return {
		consumedDataFiles: legacyAupDataFileCustody(dataFiles || [], [...referencedFiles.keys(), ...aliasedFiles.keys()],
			referencedFiles.size ? files.managedDataFiles : null),
		sampleRate: projectRate,
		tempo: { bpm: positive(attribute(project, 'time_signature_tempo', 120), 120), timeSignature: { numerator: 4, denominator: 4 } },
		selection: { startSeconds: nonNegative(attribute(project, 'sel0', 0)), endSeconds: nonNegative(attribute(project, 'sel1', 0)) },
		view: { zoom: positive(attribute(project, 'zoom', 100), 100), horizontalPosition: nonNegative(attribute(project, 'h', 0)), verticalPosition: Math.round(nonNegative(attribute(project, 'vpos', 0))) },
		tracks,
		metadata: readLegacyMetadata(project, projectFile.name),
		warnings,
		missingAudioSamples,
		opaqueExtensions: { legacyAupProject: cloneNode(project) },
	};
}

/**
 * @param {File} projectFile
 * @param {readonly File[]} dataFiles
 * @param {() => void} assertCurrent
 * @param {ReturnType<typeof indexLegacyAupFiles<File>> | null} flatIndex
 * @returns {Promise<readonly File[] | null>}
 */
export async function inspectLegacyAupManagedBlocks(projectFile, dataFiles, assertCurrent, flatIndex) {
	const plan = await planLegacyAupProject(projectFile, dataFiles, {}, assertCurrent, false, true, flatIndex);
	if (!plan?.referencedFiles.size) return null;
	if (!flatIndex) {
		const directory = normalizedPath(plan.files.managedDataDirectory);
		const projectPath = normalizedPath(projectFile.webkitRelativePath);
		if (!directory || directory.slice(0, directory.lastIndexOf('/')) !== projectPath.slice(0, projectPath.lastIndexOf('/'))) return null;
	}
	const files = [];
	for (const { file, placements, declaredSize } of plan.referencedFiles.values()) {
		assertCurrent();
		const header = new Uint8Array(await file.slice(0, LEGACY_AU_HEADER_BYTES).arrayBuffer());
		assertCurrent();
		const availableFrames = inspectAuBlockFrameCount(header, declaredSize);
		if (placements.some(({ length }) => length > availableFrames)) return null;
		files.push(file);
	}
	return files;
}

function readLegacyMetadata(project, fileName) {
	const metadata = { title: String(fileName || attribute(project, 'projname', 'Audacity project')).replace(/\.aup$/i, ''), tags: {} };
	const known = { TITLE: 'title', ARTIST: 'artist', ALBUM: 'album', TRACK: 'trackNumber', TRACKNUMBER: 'trackNumber', YEAR: 'year', COMMENTS: 'comments', COMMENT: 'comments' };
	for (const tag of children(children(project, 'tags')[0], 'tag')) {
		const name = String(attribute(tag, 'name', '')).toUpperCase();
		const value = String(attribute(tag, 'value', ''));
		if (known[name]) metadata[known[name]] = value;
		else if (name) Object.defineProperty(metadata.tags, name, { value, enumerable: true, writable: true, configurable: true });
	}
	return metadata;
}

function legacyTrackClips(trackNode) {
	const clips = children(trackNode, 'waveclip');
	if (clips.length || !children(trackNode, 'sequence').length) return clips;
	// Before Audacity 1.3, each wave track stored one sequence directly.
	return [{
		name: 'waveclip',
		attributes: { ...trackNode.attributes },
		children: trackNode.children,
	}];
}

function readLegacyClipGeometry({ clipNode, frameCount, trackRate }) {
	const trimLeftSeconds = nonNegative(attribute(clipNode, 'trimleft', 0));
	const trimRightSeconds = nonNegative(attribute(clipNode, 'trimright', 0));
	const sourceStart = Math.min(frameCount - 1, Math.round(trimLeftSeconds * trackRate));
	const sourceEnd = Math.max(sourceStart + 1, frameCount - Math.round(trimRightSeconds * trackRate));
	return {
		sourceStart,
		sourceEnd: Math.min(frameCount, sourceEnd),
		startSeconds: finite(attribute(clipNode, 'offset', 0)) + trimLeftSeconds,
		trimLeftSeconds,
		trimRightSeconds,
	};
}

function materializePhysicalTrack({ clipPlans, trackIndex, trackNode, trackRate }) {
	const clips = clipPlans.map((plan) => {
		const { clipIndex, clipNode, frameCount, geometry, envelope } = plan;
		const samples = new Float32Array(frameCount);
		plan.samples = samples;
		return {
			name: String(attribute(clipNode, 'name', `Audio ${clipIndex + 1}`)),
			channels: [samples],
			...geometry,
			stretch: 1,
			pitchCents: 0,
			speedRatio: 1,
			groupId: null,
			color: String(attribute(clipNode, 'colorindex', 'auto')),
			envelope,
			opaqueExtensions: { legacyAupWaveClip: cloneNode(clipNode) },
		};
	});
	return {
		type: 'audio',
		selected: booleanAttribute(trackNode, 'isSelected', false),
		name: String(attribute(trackNode, 'name', `Track ${trackIndex + 1}`)),
		rate: trackRate,
		channel: Number(attribute(trackNode, 'channel', 2)),
		linked: booleanAttribute(trackNode, 'linked', false),
		gain: finite(attribute(trackNode, 'gain', 1)),
		pan: clamp(finite(attribute(trackNode, 'pan', 0)), -1, 1),
		mute: booleanAttribute(trackNode, 'mute', false),
		solo: booleanAttribute(trackNode, 'solo', false),
		sampleFormat: Number(attribute(trackNode, 'sampleformat', 0x0004000f)),
		displayMode: Number(attribute(trackNode, 'display', 0)) === 1 ? 'spectrogram' : 'waveform',
		clips,
		opaqueExtensions: { legacyAupTrack: cloneNode(trackNode) },
	};
}

function planLinkedTrackLayouts(physicalPlans, budget) {
	const independentPairs = new Map();
	for (let index = 0; index < physicalPlans.length; index += 1) {
		const left = physicalPlans[index];
		const right = physicalPlans[index + 1];
		if (!booleanAttribute(left.trackNode, 'linked', false) || !right) continue;
		const independentTiming = left.trackRate !== right.trackRate || left.clipPlans.some((clip, clipIndex) => {
			const paired = right.clipPlans[clipIndex];
			return paired && (clip.frameCount !== paired.frameCount || clip.geometry.startSeconds !== paired.geometry.startSeconds
				|| clip.geometry.sourceStart !== paired.geometry.sourceStart || clip.geometry.sourceEnd !== paired.geometry.sourceEnd);
		});
		const independentEnvelopes = !independentTiming && left.clipPlans.some((clip, clipIndex) => right.clipPlans[clipIndex]
			&& JSON.stringify(clip.envelope) !== JSON.stringify(right.clipPlans[clipIndex].envelope));
		if (independentTiming || independentEnvelopes) {
			independentPairs.set(index, independentTiming ? 'timing' : 'envelopes');
		} else {
			const moreClips = left.clipPlans.length > right.clipPlans.length ? left.clipPlans : right.clipPlans;
			const pairCount = Math.min(left.clipPlans.length, right.clipPlans.length);
			for (let clipIndex = pairCount; clipIndex < moreClips.length; clipIndex += 1) {
				budget.admitStereoPadding(moreClips[clipIndex].frameCount);
			}
		}
		index += 1;
	}
	return independentPairs;
}

function linkLegacyAupTracks(physical, independentPairs, warnings) {
	const output = [];
	for (let index = 0; index < physical.length; index += 1) {
		const left = physical[index];
		const right = physical[index + 1];
		if (left.linked && right) {
			const independent = independentPairs.get(index);
			if (independent) {
				// Each native stereo clip shares one sample clock, source range, and envelope.
				for (const [channelIndex, track] of [left, right].entries()) output.push({
					...track, linked: false, channelCount: 1, channelLayout: 'mono',
					gain: left.gain, mute: left.mute, solo: left.solo,
					pan: channelIndex === 0 ? (left.pan > 0 ? 2 * left.pan - 1 : -1)
						: (left.pan < 0 ? 2 * left.pan + 1 : 1),
					clips: track.clips.map((clip, clipIndex) => ({ ...clip,
						groupId: independent === 'envelopes' && (channelIndex === 0 ? right : left).clips[clipIndex]
							? `legacy-linked-${index}-clip-${clipIndex}` : null,
					})),
				});
				warnings.push(independent === 'timing'
					? `Independent channel timing on ${left.name} was preserved on separate mono tracks.`
					: `Independent channel envelopes on ${left.name} were preserved on linked mono tracks.`);
				index += 1;
				continue;
			}
			const clips = [];
			for (let clipIndex = 0; clipIndex < Math.max(left.clips.length, right.clips.length); clipIndex += 1) {
				const first = left.clips[clipIndex] || right.clips[clipIndex];
				let leftSamples = left.clips[clipIndex]?.channels[0];
				let rightSamples = right.clips[clipIndex]?.channels[0];
				if (!leftSamples) {
					leftSamples = new Float32Array(first.channels[0].length);
				}
				if (!rightSamples) {
					rightSamples = new Float32Array(first.channels[0].length);
				}
				clips.push({ ...first, channels: [leftSamples, rightSamples] });
			}
			output.push({ ...left, channelCount: 2, channelLayout: 'stereo', clips });
			index += 1;
		} else output.push({ ...left, channelCount: 1, channelLayout: 'mono' });
	}
	return output;
}

function readLegacyAupEnvelope(clip, sampleRate) {
	const envelope = children(clip, 'envelope')[0];
	return envelope ? children(envelope, 'controlpoint').map((point) => ({ frame: Math.max(0, Math.round(nonNegative(attribute(point, 't', 0)) * sampleRate)), value: clamp(finite(attribute(point, 'val', 1)), 0, 16) })) : [];
}

function children(node, name) { const expected = normalizedName(name); return (node?.children || []).filter((child) => normalizedName(child.name) === expected); }
function findDescendant(node, name) { const expected = normalizedName(name); const pending = [node]; while (pending.length) { const entry = pending.pop(); if (normalizedName(entry?.name) === expected) return entry; appendPending(pending, entry?.children); } return null; }
function appendPending(pending, values) { for (let index = (values?.length || 0) - 1; index >= 0; index -= 1) pending.push(values[index]); }
function attribute(node, name, fallback) { const expected = normalizedName(name); for (const [key, value] of Object.entries(node?.attributes || {})) if (normalizedName(key) === expected) return value; return fallback; }
function booleanAttribute(node, name, fallback) { const value = attribute(node, name, fallback); return value === true || value === 1 || value === '1' || String(value).toLowerCase() === 'true'; }
function normalizedName(value) { return String(value || '').trim().toLowerCase(); }
function cloneNode(node) { return JSON.parse(JSON.stringify(node)); }
function positiveRate(value) { const number = Math.round(Number(value)); if (!Number.isSafeInteger(number) || number <= 0 || number > 768_000) throw new LegacyAupError('Legacy project sample rate is invalid.', 'INVALID_SAMPLE_RATE'); return number; }
function nonNegativeInteger(value) { const number = Number(value); if (!Number.isSafeInteger(number) || number < 0) throw new LegacyAupError('Legacy block length is invalid.', 'CORRUPT_BLOCK_FILE'); return number; }
function positiveBlockLength(value) { const number = nonNegativeInteger(value); if (!number) throw new LegacyAupError('Legacy block length is missing or invalid.', 'CORRUPT_BLOCK_FILE'); return number; }
function checkedFrameSum(left, right) { if (right > Number.MAX_SAFE_INTEGER - left) throw new LegacyAupError('Legacy clip length exceeds safe arithmetic.', 'CORRUPT_BLOCK_FILE'); return left + right; }
function isBlockAdmissionError(error) { return /^(?:PROJECT_BLOCK_|PROJECT_PCM_LIMIT|INVALID_BLOCK_FILE_SIZE)/u.test(String(error?.code || '')); }
function finite(value) { const number = Number(value); return finiteNumberOr(number, 0); }
function nonNegative(value) { return Math.max(0, finite(value)); }
function positive(value, fallback) { const number = Number(value); return Number.isFinite(number) && number > 0 ? number : fallback; }
function clamp(value, minimum, maximum) { return clampNumber(value, minimum, maximum); }
