/* SPDX-License-Identifier: AGPL-3.0-only */

import { createDeliveryReport, addDeliveryReportItem, sealDeliveryReport } from '../../../../delivery-report.ts';
import { ProjectTraversalNodeLimitError } from '../../../../project-traversal-node-limit-error.ts';
import { AUDIO_EDITOR_PROJECT_VALIDATION_HARD_LIMITS as limits, countAudioEditorProjectValidationStructure } from '../../../../project-validation-budget.ts';
import type { TimelineInterchangeImportPlan } from '../../../../timeline-interchange-project.ts';
import type { NativeAwaitable, NativeProjectDocument } from '../../../document/native-project-types.ts';

type ProjectOptions = Readonly<Record<string, unknown>>;
type ImportReport = TimelineInterchangeImportPlan['report'];

/** Keep the same canonical project and fill only the space left for whole editable envelopes. */
export async function createTimelineProjectWithinEnvelopeBudget(options: ProjectOptions, report: ImportReport, runtime: Readonly<{
	create: (options: ProjectOptions) => NativeAwaitable<NativeProjectDocument>;
	load: (project: unknown) => Readonly<{ project: NativeProjectDocument }>;
	assertCurrent: () => void;
}>): Promise<Readonly<{ project: NativeProjectDocument; report: ImportReport }>> {
	try { return { project: await runtime.create(options), report }; }
	catch (error) {
		if (!(error instanceof ProjectTraversalNodeLimitError) || !Array.isArray(options.clips)) throw error;
		const envelopes = new Map<string, readonly unknown[]>();
		const clips = (options.clips as readonly ProjectOptions[]).map(clip => {
			if (clip.kind !== 'audio' || typeof clip.id !== 'string' || !Array.isArray(clip.envelope) || !clip.envelope.length) return clip;
			envelopes.set(clip.id, clip.envelope);
			return { ...clip, envelope: [] };
		});
		if (!envelopes.size) throw error;
		runtime.assertCurrent();
		const base = await runtime.create({ ...options, clips });
		runtime.assertCurrent();
		let remaining = limits.maximumTraversalNodes - countAudioEditorProjectValidationStructure(base, limits);
		const omitted: { clipId: string; projectedPoints: number }[] = [];
		let retained = false;
		const fittedClips = base.clips.map(clip => {
			const envelope = envelopes.get(clip.id);
			if (!envelope) return clip;
			const cost = countAudioEditorProjectValidationStructure(envelope, limits) - (Object.hasOwn(clip, 'envelope') ? 1 : 0);
			if (cost > remaining) {
				omitted.push({ clipId: clip.id, projectedPoints: envelope.length });
				return clip;
			}
			retained = true;
			remaining -= cost;
			return { ...clip, envelope };
		});
		const project = retained ? runtime.load({ ...base, clips: fittedClips }).project : base;
		if (!omitted.length) return { project, report };
		const draft = createDeliveryReport(report.subject);
		for (const item of report.items) addDeliveryReportItem(draft, item);
		for (const { clipId, projectedPoints } of omitted) addDeliveryReportItem(draft, {
			code: `${report.subject.format}.envelope-capacity-omitted`, disposition: 'omitted', severity: 'warning',
			scope: { kind: 'clip', id: clipId }, data: { projectedPoints },
			message: 'An editable clip envelope exceeded the project’s remaining point budget. Its audio cut and static gain are retained. The original session still contains the envelope.',
		});
		return { project, report: Object.freeze({ ...sealDeliveryReport(draft), direction: 'import' }) };
	}
}
