/* SPDX-License-Identifier: AGPL-3.0-only */
import type { MidiFileDocument } from '../../../midi-file-types.ts';
import { transposeMidiFileClip } from '../../../midi-file-clip-transpose.ts';
import { midiFileDeliveryReport, type MidiSilentNoteOmission } from '../../../midi-file-delivery-report.ts';
import type { MidiProject, MidiServiceDependencies } from '../midi-service-types.ts';
import { EditorProjectChangedError } from '../../shared/lifecycle.ts';
import { isObjectValue } from '../../../../foundation/object-value.ts';

export async function deliverMidiFile(dependencies: Pick<MidiServiceDependencies, 'saveFile' | 'publishDeliveryReport'>,
	document: MidiFileDocument, format: 'midi' | 'allegro', name: string, isCurrent: () => boolean, project: MidiProject,
	silentNoteOmissions: readonly MidiSilentNoteOmission[]): Promise<unknown> {
	const prepared = transposeMidiFileClip(document, project);
	const request = format === 'midi' ? { purpose: 'interchange', bytes: (await import('../../../midi-file.ts')).writeMidiFile(prepared.document),
		mimeType: 'audio/midi', suggestedName: `${name}.mid`, extensions: ['mid', 'midi'] }
		: { purpose: 'interchange', text: (await import('../../../allegro-file.ts')).writeAllegroFile(prepared.document),
			mimeType: 'text/plain', suggestedName: `${name}.gro`, extensions: ['gro'] };
	const report = midiFileDeliveryReport(prepared.document, format, project, silentNoteOmissions, prepared.transposition);
	if (!isCurrent()) throw new EditorProjectChangedError();
	const result: unknown = await dependencies.saveFile(request);
	const canceled = isObjectValue(result) && 'cancelled' in result && result.cancelled === true;
	if (!canceled && isCurrent()) dependencies.publishDeliveryReport?.(report);
	return result;
}
