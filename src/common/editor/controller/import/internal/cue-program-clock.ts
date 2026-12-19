/* SPDX-License-Identifier: AGPL-3.0-only */

import { AudioEditorCueImportError, CUE_CD_FRAMES_PER_SECOND } from '../../../cue-import.ts';
import { addFractions, compareFractions, exactFraction, type ExactInterpolationFraction } from '../../../interpolation-curve-math.ts';
import { roundRational } from '../../../timeline-time.ts';

const MAX_CUE_CLOCK_COMPONENT = 1n << 4_096n;

/** Keep authored duration and INDEX offsets exact until projecting them onto the project sample grid. */
export function createCueProgramClock(originFrame: number, projectSampleRate: number) {
	let nextTime = exactFraction({ num: originFrame, den: projectSampleRate });
	const rate = BigInt(projectSampleRate);
	const projectFrame = (time: ExactInterpolationFraction): number => {
		try {
			return roundRational(time.numerator * rate, time.denominator, 'point');
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			throw clockError('The CUE programme exceeds the safe timeline range.');
		}
	};
	return (fileName: string, frameCount: number, sampleRate: number) => {
		const startTime = nextTime;
		const duration = exactFraction({ num: frameCount, den: sampleRate });
		nextTime = addFractions(startTime, duration);
		if (nextTime.numerator >= MAX_CUE_CLOCK_COMPONENT || nextTime.denominator >= MAX_CUE_CLOCK_COMPONENT) {
			throw clockError('The combination of CUE companion sample rates exceeds the supported timing precision.');
		}
		const startFrame = projectFrame(startTime);
		const endFrame = projectFrame(nextTime);
		if (endFrame <= startFrame) throw clockError(`The project sample rate cannot represent the duration of ${fileName}.`);
		return {
			startFrame,
			durationFrames: endFrame - startFrame,
			cueFrame(indexCdFrames: number): number {
				const offset = exactFraction({ num: indexCdFrames, den: CUE_CD_FRAMES_PER_SECOND });
				if (compareFractions(offset, duration) >= 0) {
					throw new AudioEditorCueImportError(`A CUE index lies outside ${fileName}.`, 'CUE_INDEX_OUTSIDE_MEDIA');
				}
				// An interior INDEX can round onto the exclusive clip end.
				return Math.min(projectFrame(addFractions(startTime, offset)), endFrame - 1);
			},
		};
	};
}

function clockError(message: string): AudioEditorCueImportError {
	return new AudioEditorCueImportError(message, 'CUE_PROGRAM_CLOCK');
}
