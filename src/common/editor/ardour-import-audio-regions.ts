/* SPDX-License-Identifier: AGPL-3.0-only */
import { childElement, type XmlElement } from './dawproject-xml.ts';
import { ArdourBeatClockUnavailableError, type ArdourSessionTime } from './ardour-tempo-clock.ts';
import { ardourRegionEnvelope } from './ardour-import-mix.ts';
import { addRationals, type Rational } from './timeline-time.ts';
import { timelineImportIssue, type TimelineInterchangeClip, type TimelineInterchangeDocument } from './timeline-interchange-types.ts';

type AudioRegion = Omit<TimelineInterchangeClip, 'mediaId'> & Readonly<{ gain: number }>;
type ImportIssues = TimelineInterchangeDocument['issues'][number][];

export function readArdourAudioRegion(region: XmlElement, regionId: string, time: ArdourSessionTime,
	sampleRate: number, issues: ImportIssues): AudioRegion | undefined {
	let start: Rational, duration: Rational, sourceStart: Rational;
	try {
		start = time.position(requiredTime(region, 'position'));
		duration = time.duration(requiredTime(region, 'length'), start);
		sourceStart = time.duration(requiredTime(region, 'start'), start, 'before');
	} catch (error) {
		if (!(error instanceof ArdourBeatClockUnavailableError)) throw error;
		issues.push(timelineImportIssue('ardour', 'audio-region-clock-omitted',
			'An audio region needs a usable session tempo map to resolve its cut timing.', 'omitted', { regionId, reason: error.message }));
		return undefined;
	}
	if (duration.num <= 0) throw new RangeError('Ardour region length must be positive.');
	const end = addRationals(start, duration);
	const readControl = <T>(control: string, read: () => T, fallback: T): T => {
		try { return read(); }
		catch (error) {
			if (!(error instanceof ArdourBeatClockUnavailableError)) throw error;
			issues.push(timelineImportIssue('ardour', 'audio-control-clock-omitted',
				`The audio cut is retained. Its ${control} needs a usable session tempo map.`, 'omitted', { regionId, control, reason: error.message }));
			return fallback;
		}
	};
	const envelope = readControl('envelope', () => ardourRegionEnvelope(region, time, start,
		Math.round(duration.num / duration.den * sampleRate), sampleRate, issues), []);
	const fadeIn = readControl('fade-in', () => fadeLength(region, 'FadeIn', value => time.duration(value, start)), { num: 0, den: 1 });
	const fadeOut = readControl('fade-out', () => fadeLength(region, 'FadeOut', value => time.duration(value, end, 'before')), { num: 0, den: 1 });
	if (fadeIn.num || fadeOut.num) issues.push(timelineImportIssue('ardour', 'fade-curve-converted',
		'Explicit fade lengths use the editor default curve; implicit Ardour fades are omitted.', 'converted'));
	return { id: regionId, name: region.attributes.name ?? '', start, duration, sourceStart,
		gain: regionGain(region.attributes['scale-amplitude'] ?? region.attributes['scale-gain']),
		muted: ['1', 'yes', 'true'].includes(region.attributes.muted ?? '') || (region.attributes.flags ?? '').split(',').includes('Muted'),
		envelope, fadeIn, fadeOut };
}

function requiredTime(region: XmlElement, field: string): string {
	const value = region.attributes[field];
	if (!value) throw new SyntaxError(`Ardour ${region.name} requires ${field}.`);
	return value;
}

function regionGain(value: string | undefined): number {
	if (value === undefined) return 1;
	if (!value.trim() || !Number.isFinite(Number(value))) throw new RangeError('Ardour region gain must be finite.');
	return Number(value);
}

function fadeLength(region: XmlElement, name: string, time: (value: string) => Rational): Rational {
	if (['0', 'no', 'false'].includes(region.attributes[name === 'FadeIn' ? 'fade-in-active' : 'fade-out-active'] ?? '')) return { num: 0, den: 1 };
	const fade = childElement(region, name), events = fade && childElement(childElement(fade, 'AutomationList') ?? fade, 'events');
	if (['0', 'no', 'false'].includes(fade?.attributes.active ?? '')) return { num: 0, den: 1 };
	if (!events?.text.trim()) return { num: 0, den: 1 };
	const lines = events.text.trim().split(/\r?\n/u);
	return time(lines.at(-1)!.trim().split(/\s+/u)[0]!);
}
