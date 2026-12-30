import { aup4PreOriginOutputTiming, retainedAup4BinClips } from './aup4-pre-origin.ts';
import { aup4TrackGainForExport } from './aup4-profile-values.js';
import { assignAup4OverlapLanes } from './aup4-export-overlap-lanes.ts';
import { addAup4CompatibilityItem, createAup4CompatibilityReport } from './aup4-profile.js';
import { reportAup4OwnedFeatureOmissions } from './aup4-feature-omissions.ts';
import {
	aup4WaveformDisplayConversionCode,
	isAup4AudioTrack,
	reportOmittedProjectFeatures,
} from './aup4-omitted-features.js';
import { flattenAup4MusicalMaps, isCurrentAup4MusicalSnapshot } from './aup4-musical-export.ts';
import { projectForRuntimeConsumers } from './project-current-runtime.ts';
import { projectTrackFolderMediaStateV12 } from './track-folder-media-runtime.ts';
import { flattenAup4TimelineAnnotations } from './aup4-annotation-interchange.ts';
import { editableAup4ClipFades } from './aup4-clip-fades.ts';
import { audacityClipRackDefaultFades, audacityClipRackGainLaneTrackIds, audacityClipRackInverts } from './aup4-clip-invert-projection.ts';
import { normalizeMaterialTransform } from './aup4-export-material.js';
import { aup4ClipLoopMaterial, aup4LoopMaterialFrameCount } from './aup4-clip-loop-material.ts';
import { withoutClipLoop } from './audio-clip-loop.ts';
import { planAudacityMasterControlProjection, planAudacityTrackGainAutomation } from './aup4-master-controls.ts';
import { planAup3TrackInvert } from './aup3-track-invert-projection.ts';
import { planAudacityPostRackFaders } from './aup4-post-rack-faders.ts';
import { readMidiTrack } from './midi-model.ts';
import { PROJECT_OWNED_FEATURE_REQUIREMENT_IDS } from './project-owned-feature-requirements.ts';
import { aup4LinkedSamplePlaybackRate, neutralizeAup4RenderedTimePitch } from './aup4-linked-speed-export.ts';
import { aup4WarpMaterial, aup4WarpMaterialFrameCount } from './aup4-warp-material.ts';
import {
	scaleBoundary, scaledRangeLength,
	positiveRate,
	positiveChannelCount,
	nonNegativeFrame,
	positiveFrame,
	clone,
	exportError,
} from './aup4-export-values.js';
import {
	automaticAup4CrossfadeRanges,
	createNativeTrackEnvelopeConverter,
} from './aup4-export-envelopes.js';
import {
	omitVideoContent,
	reportAup4EffectCompatibility,
} from './aup4-export-compatibility.js';
import {
	createAup4ExportSourceNormalizer,
	uniqueVariantId,
} from './aup4-export-variants.js';
import { clamp, clampUpperFirst } from '../foundation/number-clamp.ts';

export { normalizeAup4ExportSource } from './aup4-export-variants.js';


/**
 * Materialize the fixed-rate, fixed-layout tracks required by AUP4 without
 * changing the browser project. The returned project and PCM are export-only.
 */
export function normalizeAup4ExportSnapshot(project, sourceAudio = []) {
	if (!Array.isArray(sourceAudio)) throw exportError('Audacity-project source audio must be an array.', 'INVALID_SNAPSHOT');
	const plan = createAup4ExportPlan(project);
	const audioById = new Map(sourceAudio.map((source) => [source.sourceId, source]));
	const normalizedSources = [];
	const normalizeSource = createAup4ExportSourceNormalizer(plan);
	for (const sourceId of requiredAup4SourceIds(plan)) {
		const audio = audioById.get(sourceId);
		if (!audio) throw exportError(`PCM for project source ${sourceId} is missing.`, 'MISSING_SOURCE');
		normalizedSources.push(...normalizeSource(audio));
	}
	const normalizedById = new Map(normalizedSources.map((source) => [source.sourceId, source]));
	return {
		project: plan.project,
		preOrigin: plan.preOrigin,
		sources: plan.sources.map((variant) => normalizedById.get(variant.source.id)),
		compatibilityReport: plan.compatibilityReport,
	};
}

/**
 * Build the project-only part of AUP4 normalization. This deliberately does
 * not touch PCM, so callers can retain the plan while materializing one source
 * at a time from disk.
 */
export function createAup4ExportPlan(project, { editableFades = false, renderClipInvertFades = false, targetGeneration = 'aup4' } = {}) {
	if (!project || !Array.isArray(project.tracks) || !Array.isArray(project.clips) || !Array.isArray(project.sources)) {
		throw exportError('An audio editor project is required.', 'INVALID_SNAPSHOT');
	}
	// Folder media state first: an AUP4 file states what each track does, and a
	// track inside a muted folder is silent in playback and in every delivery, so
	// an export that wrote its persisted flags would hand Audacity a project that
	// plays something else. The runtime projection then resolves clip coordinates.
	project = projectTrackFolderMediaStateV12(project);
	if (isCurrentAup4MusicalSnapshot(project)) project = projectForRuntimeConsumers(project);
	const masterProjection = planAudacityMasterControlProjection(project);
	const trackGainAutomation = planAudacityTrackGainAutomation(project);
	const trackInvert = targetGeneration === 'aup3' ? planAup3TrackInvert(project) : null;
	const postRackFaders = planAudacityPostRackFaders(project);
	if (postRackFaders) {
		const featureRequirements = project.featureRequirements;
		project = { ...project, mixer: postRackFaders.mixer, ...(featureRequirements && { featureRequirements: {
			...featureRequirements, requirements: featureRequirements.requirements.filter(item => (
				item.id !== PROJECT_OWNED_FEATURE_REQUIREMENT_IDS.audioMixerGraph
			)),
		} }) };
	}
	const projectRate = positiveRate(project.sampleRate, 'project.sampleRate');
	const sourceById = new Map(project.sources.map((source) => [source.id, source]));
	const clipById = new Map(project.clips.map((clip) => [clip.id, clip]));
	const normalizedProject = clone(project);
	if (trackGainAutomation) normalizedProject.automationLanes = trackGainAutomation.lanes;
	const normalizedClipById = new Map(normalizedProject.clips.map((clip) => [clip.id, clip]));
	const retained = retainedAup4BinClips(project);
	const retainedByTrack = new Map();
	for (const { clip, binding } of retained.values()) {
		const trackClips = retainedByTrack.get(binding.trackId) ?? [];
		trackClips.push(clip);
		retainedByTrack.set(binding.trackId, trackClips);
		const normalizedClip = clone(clip);
		normalizedProject.clips.push(normalizedClip);
		normalizedClipById.set(clip.id, normalizedClip);
	}
	const preOrigin = { timing: new Map(), trackGains: new Map() };
	const normalizedSourceMetadata = [];
	const variants = new Map();
	const variantIds = new Set(sourceById.keys());
	const trackIds = new Set(project.tracks.map((track) => String(track.id)));
	const trackReplacements = new Map();
	const renderedClipInvertCounts = new Map();
	const clipRackGainLaneTrackIds = audacityClipRackGainLaneTrackIds(project);
	const compatibilityReport = createAup4CompatibilityReport('save', {
		discardedCloudMetadata: { discardedEntries: 0, nodeNames: [], attributeNames: [], tagNames: [] },
		missingAudio: [],
		networkAccessAttempted: false,
	});
	reportOmittedProjectFeatures(project, normalizedProject, compatibilityReport, masterProjection, retained);
	for (const item of trackGainAutomation?.items ?? []) addAup4CompatibilityItem(compatibilityReport, item);
	reportAup4OwnedFeatureOmissions(project, compatibilityReport, addAup4CompatibilityItem, key => key !== 'audioClipEffects'
		&& (key !== 'audioAutomation' || !trackGainAutomation));
	reportAup4EffectCompatibility(project, compatibilityReport);
	flattenAup4MusicalMaps(project, normalizedProject, compatibilityReport);
	for (let trackIndex = 0; trackIndex < project.tracks.length; trackIndex += 1) {
		const track = project.tracks[trackIndex];
		if (!isAup4AudioTrack(track)) continue;
		const normalizedTrack = normalizedProject.tracks[trackIndex];
		const automatedGain = trackGainAutomation?.faders.get(track.id);
		if (automatedGain !== undefined) normalizedTrack.gain = automatedGain;
		const nativeFader = postRackFaders?.gains.get(track.id);
		if (nativeFader !== undefined) {
			normalizedTrack.gain = nativeFader;
			addAup4CompatibilityItem(compatibilityReport, {
				code: 'TRACK_FADER_GAIN_CONVERTED', severity: 'info', disposition: 'converted',
				scope: { kind: 'track', trackId: track.id, trackIndex }, data: { authoredGain: nativeFader },
				message: 'The static gain from the imported post-effect mixer routing was written to the native track fader.',
			});
		}
		const invertEffectIndex = trackInvert?.get(track.id);
		const clipRackProjection = clipRackGainLaneTrackIds && !clipRackGainLaneTrackIds.has(track.id) && !readMidiTrack(track);
		const clips = (track.clipIds || []).map((clipId) => {
			const clip = clipById.get(clipId);
			if (!clip) throw exportError(`Audacity-project track ${track.id} references missing clip ${clipId}.`, 'INVALID_SNAPSHOT');
			return clip;
		});
		if (clips.length && masterProjection.gain !== undefined) normalizedTrack.gain = (track.gain ?? 1) * masterProjection.gain;
		if (clips.length && masterProjection.mute) normalizedTrack.mute = true;
		if (invertEffectIndex !== undefined) {
			const [invert] = normalizedTrack.effects.splice(invertEffectIndex, 1);
			addAup4CompatibilityItem(compatibilityReport, {
				code: 'AUP3_TRACK_INVERT_RENDERED', severity: 'info', disposition: 'converted',
				scope: { kind: 'track', trackId: track.id, effectId: invert.id },
				data: { effectType: invert.type, clipCount: clips.length },
			});
		}
		const retainedClips = retainedByTrack.get(track.id) ?? [];
		const nativeClips = retainedClips.length ? [...clips, ...retainedClips] : clips;
		const retainedIds = retainedClips.map(clip => clip.id);
		const restoredFader = retainedIds.length && !clips.length ? aup4TrackGainForExport(track) : undefined;
		if (restoredFader !== undefined && restoredFader > (track.gain ?? 1)) preOrigin.trackGains.set(track.id, restoredFader);
		const overlapLanes = assignAup4OverlapLanes(clips);
		const automaticCrossfades = automaticAup4CrossfadeRanges(clips);
		const referencedSources = nativeClips.map((clip) => {
			const source = sourceById.get(clip.sourceId);
			if (!source) throw exportError(`Audacity-project clip ${clip.id} references missing source ${clip.sourceId}.`, 'MISSING_SOURCE');
			return source;
		});
		const targetChannels = referencedSources.some((source) => positiveChannelCount(source.channelCount) > 1) ? 2 : 1;
		const clockSources = clips.length && retainedIds.length ? referencedSources.slice(0, clips.length) : referencedSources;
		const rates = new Set(clockSources.map((source) => positiveRate(source.sampleRate, `source ${source.id} sampleRate`)));
		const targetRate = rates.size === 1 ? rates.values().next().value : projectRate;
		if (Array.isArray(track.envelope) && track.envelope.length) {
			addAup4CompatibilityItem(compatibilityReport, {
				code: clips.length ? 'TRACK_ENVELOPE_MERGED' : 'TRACK_ENVELOPE_OMITTED_EMPTY',
				severity: clips.length ? 'info' : 'warning',
				disposition: clips.length ? 'converted' : 'omitted',
				scope: { kind: 'track', trackId: track.id },
				data: { pointCount: track.envelope.length },
			});
			normalizedTrack.envelope = [];
		}
		if (aup4WaveformDisplayConversionCode(track.displayMode)) normalizedTrack.displayMode = 'waveform';

		const convertClipEnvelope = createNativeTrackEnvelopeConverter(track);
		const initialGain = track.envelope?.find(point => point.frame === 0);
		const convertPreOriginEnvelope = retainedIds.length
			? createNativeTrackEnvelopeConverter({ ...track, envelope: initialGain ? [initialGain] : [] }) : null;
		for (const clip of nativeClips) {
			const original = retained.get(clip.id)?.binding;
			const source = sourceById.get(clip.sourceId);
			const sourceRate = positiveRate(source.sampleRate, `source ${source.id} sampleRate`);
			const sourceChannels = positiveChannelCount(source.channelCount);
			const warp = aup4WarpMaterial(project, clip);
			const loop = warp ? null : aup4ClipLoopMaterial(clip);
			const playbackRate = warp ? 1 : aup4LinkedSamplePlaybackRate(clip, sourceRate, projectRate);
			const playbackInputRate = sourceRate * playbackRate;
			const sourceFrameCount = positiveFrame(source.frameCount, `source ${source.id} frameCount`);
			const sourceStartFrame = nonNegativeFrame(clip.sourceStartFrame, `clip ${clip.id} sourceStartFrame`);
			const sourceDurationFrames = positiveFrame(
				clip.sourceDurationFrames ?? clip.durationFrames,
				`clip ${clip.id} sourceDurationFrames`,
			);
			const sourceEndFrame = sourceStartFrame + sourceDurationFrames;
			const trimStartFrames = nonNegativeFrame(clip.trimStartFrames ?? 0, `clip ${clip.id} trimStartFrames`);
			const trimEndFrames = nonNegativeFrame(clip.trimEndFrames ?? 0, `clip ${clip.id} trimEndFrames`);
			if (
				sourceEndFrame > sourceFrameCount
				|| trimStartFrames > sourceStartFrame
				|| sourceEndFrame + trimEndFrames > sourceFrameCount
			) {
				throw exportError(`Audacity-project clip ${clip.id} exceeds source ${source.id}.`, 'INVALID_SNAPSHOT');
			}
			const normalizedClip = normalizedClipById.get(clip.id);
			const crossfades = automaticCrossfades.get(String(clip.id));
			const fadeRequest = renderClipInvertFades && !editableFades && targetRate === sourceRate && targetChannels === source.channelCount
				? audacityClipRackDefaultFades(clip, source) : undefined;
			const clipInverts = clipRackProjection && !original && !crossfades?.crossfadeInRanges?.length
				&& !crossfades?.crossfadeOutRanges?.length ? audacityClipRackInverts(clip, source, projectRate, fadeRequest) : undefined;
			const clipInvertFades = clipInverts ? fadeRequest : undefined;
			const nativeFades = editableFades ? editableAup4ClipFades(clip, crossfades) : null;
			const envelopeConversion = original
				? convertPreOriginEnvelope(preOrigin.trackGains.has(track.id) ? { ...clip, gain: (clip.gain ?? 1) / original.clipGain } : clip,
					undefined, nativeFades)
				: convertClipEnvelope(clip, crossfades, clipInvertFades ?? nativeFades);
			const sliceStartFrame = loop ? sourceStartFrame : sourceStartFrame - trimStartFrames;
			const sliceEndFrame = loop ? sourceEndFrame : sourceEndFrame + trimEndFrames;
			const clipPolarityInverted = Boolean(clip.inverted) !== ((clipInverts?.length ?? 0) % 2 === 1);
			const transform = {
				warp,
				loop,
				playbackRate,
				sliceStartFrame,
				sliceEndFrame,
				reversed: Boolean(clip.reversed),
				inverted: clipPolarityInverted !== (invertEffectIndex !== undefined),
				...(clipInverts && { clipRackInvert: true }),
				...(clipInvertFades && { clipInvertFades }),
				pcmGain: envelopeConversion.pcmGain,
			};
			const variant = materializeVariant(source, targetRate, targetChannels, transform);
			if (original) preOrigin.timing.set(clip.id, aup4PreOriginOutputTiming(original, variant.source.frameCount, targetRate));
			const scaledSliceStart = scaleBoundary(sliceStartFrame, playbackInputRate, targetRate);
			const scaledSliceEnd = scaleBoundary(sliceEndFrame, playbackInputRate, targetRate);
			const scaledSourceStart = scaleBoundary(sourceStartFrame, playbackInputRate, targetRate);
			const scaledSourceEnd = Math.max(scaledSourceStart + 1, scaleBoundary(sourceEndFrame, playbackInputRate, targetRate));
			const rawRelativeSourceStart = clip.reversed
				? scaledSliceEnd - scaledSourceEnd
				: scaledSourceStart - scaledSliceStart;
			const rawRelativeSourceEnd = clip.reversed
				? scaledSliceEnd - scaledSourceStart
				: scaledSourceEnd - scaledSliceStart;
			const relativeSourceStart = clamp(rawRelativeSourceStart, 0, variant.source.frameCount - 1);
			const relativeSourceEnd = clampUpperFirst(rawRelativeSourceEnd, relativeSourceStart + 1, variant.source.frameCount);
			normalizedClip.sourceId = variant.source.id;
			normalizedClip.sourceStartFrame = relativeSourceStart;
			normalizedClip.sourceDurationFrames = Math.max(1, relativeSourceEnd - relativeSourceStart);
			normalizedClip.trimStartFrames = Math.min(relativeSourceStart, clip.reversed
				? scaledRangeLength(sourceEndFrame, sliceEndFrame, playbackInputRate, targetRate)
				: scaledRangeLength(sliceStartFrame, sourceStartFrame, playbackInputRate, targetRate));
			normalizedClip.trimEndFrames = Math.min(variant.source.frameCount - relativeSourceEnd, clip.reversed
				? scaledRangeLength(sliceStartFrame, sourceStartFrame, playbackInputRate, targetRate)
				: scaledRangeLength(sourceEndFrame, sliceEndFrame, playbackInputRate, targetRate));
			if (loop) {
				Object.assign(normalizedClip, { sourceStartFrame: 0, sourceDurationFrames: variant.source.frameCount,
					trimStartFrames: 0, trimEndFrames: 0, opaqueExtensions: withoutClipLoop(normalizedClip.opaqueExtensions) });
				addAup4CompatibilityItem(compatibilityReport, {
					code: 'CLIP_LOOP_RENDERED', severity: 'info', disposition: 'converted',
					scope: { kind: 'clip', trackId: track.id, clipId: clip.id }, data: loop,
				});
			}
			if (warp) {
				Object.assign(normalizedClip, { sourceStartFrame: 0, sourceDurationFrames: variant.source.frameCount,
					trimStartFrames: 0, trimEndFrames: 0, warpMap: null,
					opaqueExtensions: withoutClipLoop(normalizedClip.opaqueExtensions) });
				neutralizeAup4RenderedTimePitch(normalizedClip);
				addAup4CompatibilityItem(compatibilityReport, { code: 'AUDIO_WARP_RENDERED', severity: 'info',
					disposition: 'converted', scope: { kind: 'clip', trackId: track.id, clipId: clip.id },
					data: { pointCount: warp.clip.warpMap.points.length } });
			}
			if (Object.hasOwn(clip, 'gain') || envelopeConversion.converted) normalizedClip.gain = 1;
			if (Object.hasOwn(clip, 'fadeInFrames') || envelopeConversion.converted) normalizedClip.fadeInFrames = nativeFades?.fadeInFrames ?? 0;
			if (Object.hasOwn(clip, 'fadeOutFrames') || envelopeConversion.converted) normalizedClip.fadeOutFrames = nativeFades?.fadeOutFrames ?? 0;
			if (Object.hasOwn(clip, 'reversed') || clip.reversed) normalizedClip.reversed = false;
			if (Object.hasOwn(clip, 'inverted') || transform.inverted) normalizedClip.inverted = false;
			if (clipInvertFades) addAup4CompatibilityItem(compatibilityReport, {
				code: 'CLIP_FADES_BAKED_FOR_INVERT', severity: 'warning', disposition: 'converted',
				scope: { kind: 'clip', trackId: track.id, clipId: clip.id }, data: { sourceId: source.id },
				message: 'Clip fades were baked into the exported audio and can no longer be edited in this copy.',
			});
			if (clipInverts) {
				const renderedEffects = new Set(clipInverts);
				normalizedClip.effects = normalizedClip.effects.filter((_effect, index) => !renderedEffects.has(clip.effects[index]));
				renderedClipInvertCounts.set(clip.id, clipInverts.length);
				for (const effect of clipInverts) {
					addAup4CompatibilityItem(compatibilityReport, {
						code: 'CLIP_INVERT_RENDERED', severity: 'info', disposition: 'converted',
						scope: { kind: 'clip', trackId: track.id, clipId: clip.id, effectId: effect.id },
						data: { sourceId: source.id },
						message: 'Clip Invert was applied to the exported audio.',
					});
				}
			}
			normalizedClip.envelope = envelopeConversion.points;
			if (clip.linkPitchAndTempo === true) {
				neutralizeAup4RenderedTimePitch(normalizedClip);
				addAup4CompatibilityItem(compatibilityReport, {
					code: 'LINKED_PITCH_TEMPO_RENDERED', severity: 'info', disposition: 'converted',
					scope: { kind: 'clip', trackId: track.id, clipId: clip.id },
					data: { sourceId: source.id, playbackRate },
				});
			}
			if (sourceRate !== targetRate) {
				addAup4CompatibilityItem(compatibilityReport, {
					code: 'SOURCE_RESAMPLED',
					severity: 'info',
					disposition: 'converted',
					scope: { kind: 'clip', trackId: track.id, clipId: clip.id },
					data: { sourceId: source.id, fromRate: sourceRate, toRate: targetRate },
				});
			}
			if (sourceChannels === 1 && targetChannels === 2) {
				addAup4CompatibilityItem(compatibilityReport, {
					code: 'MONO_DUPLICATED_TO_STEREO',
					severity: 'info',
					disposition: 'converted',
					scope: { kind: 'clip', trackId: track.id, clipId: clip.id },
					data: { sourceId: source.id },
				});
			} else if (sourceChannels > 2) {
				addAup4CompatibilityItem(compatibilityReport, {
					code: 'MULTICHANNEL_DOWNMIXED_TO_STEREO',
					severity: 'warning',
					disposition: 'converted',
					scope: { kind: 'clip', trackId: track.id, clipId: clip.id },
					data: { sourceId: source.id, fromChannels: sourceChannels, toChannels: 2 },
				});
			}
			if (clip.reversed) {
				addAup4CompatibilityItem(compatibilityReport, {
					code: 'REVERSED_CLIP_RENDERED',
					severity: 'info',
					disposition: 'converted',
					scope: { kind: 'clip', trackId: track.id, clipId: clip.id },
					data: { sourceId: source.id },
				});
			}
			if (clip.inverted && invertEffectIndex === undefined && !clipInverts) {
				addAup4CompatibilityItem(compatibilityReport, {
					code: 'INVERTED_CLIP_RENDERED',
					severity: 'info',
					disposition: 'converted',
					scope: { kind: 'clip', trackId: track.id, clipId: clip.id },
					data: { sourceId: source.id },
				});
			}
			if (sliceStartFrame !== 0 || sliceEndFrame !== sourceFrameCount) {
				addAup4CompatibilityItem(compatibilityReport, {
					code: 'CLIP_SOURCE_RANGE_ISOLATED',
					severity: 'info',
					disposition: 'converted',
					scope: { kind: 'clip', trackId: track.id, clipId: clip.id },
					data: {
						sourceId: source.id,
						fromFrame: sliceStartFrame,
						toFrame: sliceEndFrame,
					},
				});
			}
			if (envelopeConversion.converted) {
				addAup4CompatibilityItem(compatibilityReport, {
					code: 'CLIP_GAIN_AUTOMATION_MERGED',
					severity: 'info',
					disposition: 'converted',
					scope: { kind: 'clip', trackId: track.id, clipId: clip.id },
					data: {
						pcmGain: envelopeConversion.pcmGain,
						fadeInFrames: Number(clip.fadeInFrames || 0),
						fadeOutFrames: Number(clip.fadeOutFrames || 0),
						automaticCrossfade: envelopeConversion.automaticCrossfade,
					},
				});
			}
		}

		function materializeVariant(source, targetRate, targetChannels, transform) {
			const sourceRate = positiveRate(source.sampleRate, `source ${source.id} sampleRate`);
			const inputFrameCount = positiveFrame(source.frameCount, `source ${source.id} frameCount`);
			const materialTransform = normalizeMaterialTransform(transform, inputFrameCount);
			const key = JSON.stringify([source.id, targetRate, targetChannels, materialTransform]);
			const existing = variants.get(key);
			if (existing) return existing;
			const playbackInputRate = sourceRate * (materialTransform?.playbackRate ?? 1);
			const sliceStartFrame = materialTransform?.sliceStartFrame ?? 0;
			const sliceEndFrame = materialTransform?.sliceEndFrame ?? inputFrameCount;
			const periodFrameCount = Math.max(1, scaledRangeLength(sliceStartFrame, sliceEndFrame, playbackInputRate, targetRate));
			const outputFrameCount = materialTransform?.warp ? aup4WarpMaterialFrameCount(materialTransform.warp, targetRate) : materialTransform?.loop
				? aup4LoopMaterialFrameCount(materialTransform.loop, periodFrameCount) : periodFrameCount;
			const variantId = uniqueVariantId(source.id, targetRate, targetChannels, variantIds);
			const normalizedSource = {
				...clone(source),
				id: variantId,
				storageKey: variantId,
				frameCount: outputFrameCount,
				channelCount: targetChannels,
				sampleRate: targetRate,
				sampleFormat: 'float32',
			};
			const result = {
				source: normalizedSource,
				inputSourceId: source.id,
				inputSource: clone(source),
				targetRate,
				targetChannels,
				transform: materialTransform,
			};
			variants.set(key, result);
			normalizedSourceMetadata.push(normalizedSource);
			return result;
		}

		if (retainedIds.length) normalizedTrack.clipIds = [...(normalizedTrack.clipIds ?? []), ...retainedIds];
		if (overlapLanes.length > 1) {
			const laneTracks = overlapLanes.map((clipIds, laneIndex) => {
				if (laneIndex === 0) {
					normalizedTrack.clipIds = [...clipIds, ...retainedIds];
					return normalizedTrack;
				}
				const lane = clone(normalizedTrack);
				lane.id = uniqueLaneTrackId(track.id, laneIndex + 1, trackIds);
				lane.name = `${String(track.name || 'Audio Track')} (overlap lane ${laneIndex + 1})`;
				lane.clipIds = clipIds;
				lane.opaqueExtensions = {};
				return lane;
			});
			trackReplacements.set(track.id, laneTracks);
			addAup4CompatibilityItem(compatibilityReport, {
				code: 'OVERLAPPING_CLIPS_SPLIT_TO_LANES',
				severity: 'warning',
				disposition: 'converted',
				scope: { kind: 'track', trackId: track.id },
				data: {
					laneCount: overlapLanes.length,
					clipCount: clips.length,
				},
			});
			if (normalizedTrack.effectsActive !== false && (normalizedTrack.effects || []).some((effect) => effect.enabled !== false)) {
				addAup4CompatibilityItem(compatibilityReport, {
					code: 'TRACK_EFFECT_RACK_DUPLICATED_FOR_OVERLAP',
					severity: 'warning',
					disposition: 'converted',
					scope: { kind: 'track', trackId: track.id },
					data: { laneCount: overlapLanes.length },
				});
			}
		}
	}

	flattenAup4TimelineAnnotations(project, normalizedProject, compatibilityReport);
	if (trackReplacements.size) {
		normalizedProject.tracks = normalizedProject.tracks.flatMap((track) => (
			trackReplacements.get(track.id) || [track]
		));
		expandSplitTrackSelection(normalizedProject, trackReplacements);
	}
	omitVideoContent(normalizedProject, project);
	const clipEffectsRendered = renderedClipInvertCounts.size > 0
		&& !project.projectBin?.clips?.some(clip => clip.kind === 'audio' && clip.effects?.length)
		&& project.clips.every(clip => clip.kind !== 'audio' || !clip.effects?.length
			|| clip.effects.length === renderedClipInvertCounts.get(clip.id));
	if (!clipEffectsRendered) {
		reportAup4OwnedFeatureOmissions(project, compatibilityReport, addAup4CompatibilityItem, key => key === 'audioClipEffects');
	}
	normalizedProject.sources = normalizedSourceMetadata;
	return {
		project: normalizedProject,
		preOrigin,
		sources: [...variants.values()].map((variant) => ({
			inputSourceId: variant.inputSourceId,
			inputSource: variant.inputSource,
			source: variant.source,
			targetRate: variant.targetRate,
			targetChannels: variant.targetChannels,
			transform: variant.transform,
		})),
		compatibilityReport,
	};
}

/** Return the original project-source ids needed by an export plan. */
export function requiredAup4SourceIds(plan) {
	assertExportPlan(plan);
	return [...new Set(plan.sources.map((variant) => variant.inputSourceId))];
}

function uniqueLaneTrackId(trackId, laneNumber, usedIds) {
	const base = `${trackId}-aup4-overlap-${laneNumber}`;
	let id = base;
	let suffix = 1;
	while (usedIds.has(id)) id = `${base}-${++suffix}`;
	usedIds.add(id);
	return id;
}

function expandSplitTrackSelection(project, replacements) {
	const expand = (ids) => (Array.isArray(ids) ? ids.flatMap((id) => (
		replacements.get(id)?.map((track) => track.id) || [id]
	)) : ids);
	if (project.selection) project.selection.trackIds = expand(project.selection.trackIds);
	if (project.view) project.view.selectedTrackIds = expand(project.view.selectedTrackIds);
}

function assertExportPlan(plan) {
	if (!plan?.project || !Array.isArray(plan.sources)) throw exportError('An Audacity-project export plan is required.', 'INVALID_SNAPSHOT');
}
