/* SPDX-License-Identifier: AGPL-3.0-only */

import { nativeEffectId } from './aup4-effect-profiles.js';
import type { Audacity41NativeStep } from './audacity-41-macro-step.ts';
import { isFiniteNumber, isNonBlankString } from '../foundation/scalar-admission.ts';

type Generator = 'tone' | 'chirp' | 'noise' | 'silence' | 'dtmf';
type Options = Readonly<Record<string, unknown>>;
const GENERATORS = new Map<string, Generator>([
	['Tone', 'tone'], ['Chirp', 'chirp'], ['Noise', 'noise'], ['Silence', 'silence'], ['DTMF Tones', 'dtmf'],
].map(([symbol, type]) => [`command://effects/apply/${encodeURIComponent(String(nativeEffectId(symbol)))}`, type as Generator]));
const WAVEFORMS: Readonly<Record<string, string>> = { Sine: 'sine', Square: 'square', Sawtooth: 'sawtooth',
	'Square, no alias': 'square-no-alias', Triangle: 'triangle' };
const NOISE: Readonly<Record<string, string>> = { White: 'white', Pink: 'pink', Brownian: 'brown' };

/** Use the existing editor generators with the parameters saved by Audacity 4.1. */
export function audacity41GeneratorStep(step: Audacity41NativeStep): Readonly<{ type: Generator; options: Options }> | null {
	if (!('command' in step) || Object.hasOwn(step.params, 'Use_Preset') || Object.hasOwn(step.params, 'Use Preset')) return null;
	const type = GENERATORS.get(step.command);
	if (!type) return null;
	const params = step.params;
	const common = { durationSeconds: numberSetting(params, 'LastUsedDuration', 30, Number.MIN_VALUE, 86_400) };
	if (type === 'silence') return { type, options: common };
	if (type === 'noise') return { type, options: { ...common, amplitude: amplitude(params),
		color: enumSetting(params.Type ?? 'White', NOISE) } };
	if (type === 'dtmf') return dtmfSettings(params, common.durationSeconds);
	const wave = { ...common, waveform: enumSetting(params.Waveform ?? 'Sine', WAVEFORMS) };
	if (type === 'tone') return { type, options: { ...wave, amplitude: amplitude(params), frequency: frequency(params, 'Frequency', 440) } };
	return { type, options: { ...wave, startFrequency: frequency(params, 'StartFreq', 440), endFrequency: frequency(params, 'EndFreq', 1320),
		startAmplitude: numberSetting(params, 'StartAmp', 0.8, 0, 1), endAmplitude: numberSetting(params, 'EndAmp', 0.1, 0, 1),
		interpolation: enumSetting(params.Interpolation ?? 'Linear', { Linear: 'linear', Logarithmic: 'logarithmic' }) } };
}

function dtmfSettings(params: Options, durationSeconds: number) {
	const dutyCycle = numberSetting(params, Object.hasOwn(params, 'Duty_Cycle') ? 'Duty_Cycle' : 'Duty Cycle', 55, 0, 100) / 100;
	const source = params.Sequence ?? 'audacity';
	if (typeof source !== 'string' || source.length > 1024 || !/^[0-9A-Da-z*#]+$/u.test(source)) throw new RangeError('Audacity DTMF has an invalid sequence.');
	const sequence = source.replace(/[a-z]/gu, letter => String(2 + ['abc', 'def', 'ghi', 'jkl', 'mno', 'pqrs', 'tuv', 'wxyz']
		.findIndex(group => group.includes(letter))));
	if (dutyCycle === 0 && sequence.length > 1) return { type: 'silence' as const, options: { durationSeconds } };
	const toneFraction = sequence.length === 1 ? 1 : dutyCycle;
	const slot = durationSeconds / (sequence.length - 1 + toneFraction);
	return { type: 'dtmf' as const, options: { sequence, amplitude: amplitude(params), durationSeconds,
		toneSeconds: slot * toneFraction, silenceSeconds: slot * (1 - toneFraction) } };
}

function amplitude(params: Options) { return numberSetting(params, 'Amplitude', 0.8, 0, 1); }
function frequency(params: Options, key: string, fallback: number) { return numberSetting(params, key, fallback, 1, Number.MAX_VALUE); }

function enumSetting(value: unknown, values: Readonly<Record<string, string>>): string {
	if (typeof value !== 'string' || !Object.hasOwn(values, value)) throw new RangeError('Audacity generator has an unknown setting.');
	return values[value]!;
}

function numberSetting(params: Options, key: string, fallback: number, minimum: number, maximum: number): number {
	const value = params[key] ?? fallback;
	const number = isNonBlankString(value) ? Number(value) : value;
	if (!isFiniteNumber(number) || number < minimum || number > maximum) {
		throw new RangeError(`Audacity generator has an invalid ${key} setting.`);
	}
	return number;
}
