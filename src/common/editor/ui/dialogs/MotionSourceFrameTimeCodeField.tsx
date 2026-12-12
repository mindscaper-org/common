/* SPDX-License-Identifier: AGPL-3.0-only */

import { useState } from 'react';
import type { TimeCodeFormat } from '@soundscaper/design-system/TimeCode';
import AudioEditorTimeCodeInput from '../AudioEditorTimeCodeInput.tsx';
import { isNativeSourceFrameFormat, sourceFrameTimeCodeClock } from '../source-frame-timecode-clock.ts';

interface MotionSourceFrameTimeCodeFieldProps {
	readonly label: string;
	readonly source: unknown;
	readonly value: number;
	readonly minimum: number;
	readonly maximum: number;
	readonly sampleRate: number;
	readonly disabled: boolean;
	readonly onChange: (value: number) => void;
}

/** Analysis ranges store source ordinals, independently of the sequence clock. */
export default function MotionSourceFrameTimeCodeField(props: MotionSourceFrameTimeCodeFieldProps) {
	const clock = sourceFrameTimeCodeClock(props.source);
	const [format, setFormat] = useState<TimeCodeFormat>('hh:mm:ss+frames');
	const ordinalClock = clock === null || isNativeSourceFrameFormat(format);
	const nominalRate = clock?.rate ?? 1;
	return <AudioEditorTimeCodeInput label={props.label} format={clock === null ? 'film-frames' : format}
		unit={ordinalClock ? 'frames' : 'seconds'} rate={nominalRate} frameRate={nominalRate} sampleRate={props.sampleRate}
		value={ordinalClock ? props.value : clock.secondsAt(props.value)}
		minimum={ordinalClock ? props.minimum : clock.secondsAt(props.minimum)}
		maximum={ordinalClock ? props.maximum : clock.secondsAt(props.maximum)}
		disabled={props.disabled} showFormatSelector={clock !== null} onFormatChange={setFormat}
		onChange={(value) => props.onChange(ordinalClock ? value : clock.frameAt(value))} />;
}
