/* SPDX-License-Identifier: AGPL-3.0-only */

import type { Audacity41NativeStep } from './audacity-41-macro-step.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';

export const AUDACITY_41_EXPORT_HANDLER = 'importexport/export/audio';
const EXPORT_COMMAND_PREFIX = 'command://importexport/export/settings/';
const PCM_ENCODINGS = { PCM16: 16, PCM24: 24, PCM32: 32, Float32: 32 } as const;
const MP3_PRESETS = ['preset-insane', 'preset-extreme', 'preset-standard', 'preset-medium'];
const MP3_RATES = new Set([8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 192, 224, 256, 320]);
const COMMON_RATES = [8000, 11025, 16000, 22050, 32000, 44100, 48000];
const SAMPLE_RATES = [...COMMON_RATES, 88200, 96000, 176400, 192000, 352800, 384000];
const MP3_SAMPLE_RATES = [...COMMON_RATES, 12000, 24000];

export function isAudacity41ExportStep(step: Audacity41NativeStep): boolean {
	return 'custom' in step ? step.custom === AUDACITY_41_EXPORT_HANDLER
		: 'command' in step && ['wav', 'flac', 'mp3', 'ogg'].some(format => step.command === EXPORT_COMMAND_PREFIX + format);
}

export function audacity41ExportSettings(step: Audacity41NativeStep, project: Readonly<{ title?: unknown; stereo?: boolean; sampleRate?: number }>) {
	if (!isAudacity41ExportStep(step)) throw new TypeError('An Audacity audio export step is required.');
	const data = 'custom' in step ? readOptions(step.data) : 'command' in step ? { ...step.params, format: step.command.slice(EXPORT_COMMAND_PREFIX.length) } : {};
	const { format, channels = 'Auto', sampleRate = 'project', fileName = '', folder = '' } = data;
	if (typeof fileName !== 'string' || typeof folder !== 'string' || fileName.length > 1024 || folder.length > 4096) {
		throw new RangeError('Audacity audio export has an invalid filename or folder.');
	}
	const name = (fileName || '{ProjectName}').replaceAll('{ProjectName}', () => String(project.title || 'Untitled project'));
	const base = { mode: 'mix', range: 'project', outputFileName: name, saveToFile: true,
		channelMapping: exportChannels(channels, project.stereo === true), sampleRate: exportRate(sampleRate, format === 'mp3', project.sampleRate) };
	if (format === 'wav') {
		const encoding = data.encoding ?? 'PCM16';
		if (typeof encoding !== 'string' || !Object.hasOwn(PCM_ENCODINGS, encoding)) throw new RangeError('Unsupported Audacity WAV encoding.');
		return { ...base, format: 'wav' as const, bitDepth: PCM_ENCODINGS[encoding as keyof typeof PCM_ENCODINGS], floatingPoint: encoding === 'Float32' };
	}
	if (format === 'flac') {
		const bitDepth = integerOption(data.bitDepth ?? '16', 16, 24);
		if (bitDepth !== 16 && bitDepth !== 24) throw new RangeError('Audacity FLAC bit depth must be 16 or 24.');
		return { ...base, format: 'flac' as const, bitDepth, compressionLevel: integerOption(data.level ?? '5', 0, 8) };
	}
	if (format === 'ogg') return { ...base, format: 'ogg-vorbis' as const, quality: integerOption(data.quality ?? '6', 0, 10) };
	if (format === 'mp3') return { ...base, format: 'mp3' as const, ...mp3Quality(data.quality ?? 'preset-standard') };
	throw new RangeError(`Unsupported Audacity export format ${String(format)}.`);
}

export function audacity41ExportIsStereo(project: Readonly<{ sources?: unknown; tracks?: unknown; clips?: unknown }>): boolean {
	const tracks = records(project.tracks).filter(track => track.type === undefined || track.type === 'audio');
	const clipIds = new Set(tracks.flatMap(track => Array.isArray(track.clipIds) ? track.clipIds as readonly unknown[] : []));
	const sourceIds = new Set(records(project.clips).filter(clip => clipIds.has(clip.id)).map(clip => clip.sourceId));
	return records(project.sources).some(source => sourceIds.has(source.id) && typeof source.channelCount === 'number' && source.channelCount > 1)
		|| tracks.some(track => typeof track.pan === 'number' && track.pan !== 0);
}

function records(value: unknown): readonly Readonly<Record<string, unknown>>[] {
	return Array.isArray(value) ? value.filter(entry => entry && typeof entry === 'object') as readonly Readonly<Record<string, unknown>>[] : [];
}

function readOptions(value: unknown): Readonly<Record<string, unknown>> {
	if (!isNonArrayObject(value)) throw new TypeError('Audacity audio export needs a settings object.');
	return value as Readonly<Record<string, unknown>>;
}

function exportChannels(channels: unknown, stereo: boolean): 'mono' | 'stereo' {
	if (channels === 'Auto') return stereo ? 'stereo' : 'mono';
	if (channels === 'Mono' || channels === 'Stereo') return channels === 'Mono' ? 'mono' : 'stereo';
	throw new RangeError('Unsupported Audacity audio export channel layout.');
}

function exportRate(value: unknown, mp3: boolean, projectRate?: number): number | undefined {
	const rates = mp3 ? MP3_SAMPLE_RATES : SAMPLE_RATES;
	if (value === 'project') return mp3 && projectRate !== undefined
		? rates.reduce((nearest, rate) => Math.abs(rate - projectRate) < Math.abs(nearest - projectRate) ? rate : nearest) : undefined;
	const requested = integerOption(value, 8000, 384000);
	if (!rates.includes(requested)) throw new RangeError('Unsupported Audacity audio export sample rate.');
	return requested;
}

function mp3Quality(value: unknown) {
	if (typeof value !== 'string') throw new RangeError('Unsupported Audacity MP3 quality.');
	const bitRatePreset = MP3_PRESETS.indexOf(value);
	if (bitRatePreset >= 0) return { bitRateMode: 'preset', bitRatePreset };
	const variable = /^vbr-v([0-9])$/u.exec(value);
	if (variable) return { bitRateMode: 'variable', vbrQuality: Number(variable[1]) };
	const fixed = /^(abr|cbr)-(\d+)$/u.exec(value);
	const rate = Number(fixed?.[2]);
	if (!fixed || !MP3_RATES.has(rate)) throw new RangeError('Unsupported Audacity MP3 quality.');
	return fixed[1] === 'abr' ? { bitRateMode: 'average', averageBitRate: rate } : { bitRateMode: 'constant', bitRate: rate };
}

function integerOption(value: unknown, minimum: number, maximum: number): number {
	const number = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
	if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
		throw new RangeError('Audacity audio export has an invalid numeric setting.');
	}
	return number;
}
