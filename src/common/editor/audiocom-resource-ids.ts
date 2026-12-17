/* SPDX-License-Identifier: AGPL-3.0-only */

export const AUDIOCOM_SNAPSHOT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
export const AUDIOCOM_PROJECT_ID = /^[1-9]\d{0,15}$/u;
export const AUDIOCOM_AUDIO_ID = /^(?:[1-9]\d{0,31}|shared-[a-f0-9]{32})$/u;

export const AUDIOCOM_CLOUD_BYTES = 100_000_000;
export const AUDIOCOM_CLOUD_BLOCKS = 1000;
export const AUDIOCOM_CLOUD_BLOCK_BYTES = 4 * 1024 * 1024;
export const AUDIOCOM_CLOUD_METADATA_BYTES = 8 * 1024 * 1024;
