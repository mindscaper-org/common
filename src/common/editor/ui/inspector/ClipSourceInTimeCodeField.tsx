/* SPDX-License-Identifier: AGPL-3.0-only */

import { useState } from 'react';
import type { TimeCodeFormat } from '@soundscaper/design-system/TimeCode';
import AudioEditorTimeCodeInput from '../AudioEditorTimeCodeInput.tsx';
import EditorControlLabel from '../EditorControlLabel.tsx';
import { isNativeSourceFrameFormat, sourceFrameTimeCodeClock } from '../source-frame-timecode-clock.ts';
import { isNonArrayObject } from '../../../foundation/non-array-object.ts';

interface ClipSourceInTimeCodeFieldProps {
	readonly label: string;
	readonly value: number;
	readonly source: unknown;
	readonly sampleRate: number;
	readonly frameRate?: number;
	readonly disabled: boolean;
	readonly onCommit: (value: number) => unknown;
}

/** Native video source positions are ordinals; audio positions are samples. */
export default function ClipSourceInTimeCodeField({
	label, value, source, sampleRate, frameRate, disabled, onCommit,
}: ClipSourceInTimeCodeFieldProps) {
	const video = isNativeVideoSource(source) ? source : null;
	const clock = video ? sourceFrameTimeCodeClock(video) : null;
	const [format, setFormat] = useState<TimeCodeFormat>('hh:mm:ss+milliseconds');
	const missingTiming = video !== null && clock === null;
	const nativeFrames = missingTiming || (clock !== null && isNativeSourceFrameFormat(format));
	const nominalRate = clock?.rate ?? 1;
	const lastFrame = video ? Number(video.sourceFrameCount) - 1 : undefined;
	return <label className="audio-editor-field" data-clip-field="sourceInFrame"><EditorControlLabel>{label}</EditorControlLabel>
		<AudioEditorTimeCodeInput label={label} value={clock && !nativeFrames ? clock.secondsAt(value) : value}
			unit={nativeFrames ? 'frames' : clock ? 'seconds' : 'samples'}
			rate={nativeFrames ? nominalRate : sampleRate} sampleRate={sampleRate}
			frameRate={nativeFrames ? nominalRate : clock?.rate ?? frameRate}
			format={missingTiming ? 'film-frames' : format} showFormatSelector={!missingTiming} onFormatChange={setFormat}
			maximum={nativeFrames ? lastFrame : undefined}
			disabled={disabled} onCommit={(position) => onCommit(clock && !nativeFrames && lastFrame !== undefined
				? Math.min(lastFrame, clock.frameAt(position))
				: position)} />
	</label>;
}

function isNativeVideoSource(value: unknown): value is Readonly<Record<string, unknown>> {
	return isNonArrayObject(value)
		&& (value as Readonly<Record<string, unknown>>).kind === 'video'
		&& Number.isSafeInteger((value as Readonly<Record<string, unknown>>).sourceFrameCount)
		&& Number((value as Readonly<Record<string, unknown>>).sourceFrameCount) > 0;
}
