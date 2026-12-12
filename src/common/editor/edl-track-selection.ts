/* SPDX-License-Identifier: AGPL-3.0-only */

/** Use the same picture selection for EDL timing preparation and list construction. */
export function firstPopulatedEdlPictureTrack<Track extends Readonly<Record<string, unknown>>>(tracks: readonly Track[]): Track | undefined {
	return tracks.find(track => track.type === 'video' && Array.isArray(track.clipIds) && track.clipIds.length > 0);
}
