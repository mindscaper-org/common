import { Button } from '@soundscaper/design-system/Button';
import { Icon } from '@soundscaper/design-system/Icon';
import { ToggleToolButton } from '@soundscaper/design-system/ToggleToolButton';
import { selectAudioEditorEditBlock } from './edit-blocking.ts';
import { resolveSampleSmoothingTimelineRange } from '../selection-range.ts';

export default function AudioEditorSampleTools({ controller, snapshot, projectIndex, copy, run }) {
	const sampleEdit = snapshot.sampleEdit;
	if (!sampleEdit?.available) return null;
	const editBlock = selectAudioEditorEditBlock(snapshot);
	const blocked = editBlock.blocked;
	const clip = projectIndex.clipById.get(snapshot.selectedClipId);
	const track = projectIndex.trackByClipId.get(snapshot.selectedClipId);
	const smoothingDisabled = blocked || sampleEdit.processing || clip?.kind !== 'audio' || track?.locked
		|| snapshot.missingSourceIds?.includes(clip.sourceId)
		|| !resolveSampleSmoothingTimelineRange(clip, snapshot.selection, snapshot.project?.selection);
	return (
		<div
			className="audio-editor-sample-tools"
			data-sample-edit-tools
			data-edit-block-reason={editBlock.reason || undefined}
			role="toolbar"
			aria-label={copy.sampleTools}
		>
			<ToggleToolButton
				icon="brush"
				isActive={sampleEdit.mode === 'pencil'}
				disabled={blocked || sampleEdit.processing || !snapshot.selectedClipId}
				ariaLabel={copy.samplePencil}
				onClick={() => run(() => controller.actions.sampleEdit.setMode(sampleEdit.mode === 'pencil' ? null : 'pencil'))}
			/>
			<Button
				variant="secondary"
				size="small"
				icon={<Icon name="automation" size={14} />}
				disabled={smoothingDisabled}
				onClick={() => run(() => controller.actions.sampleEdit.smooth({ clipId: snapshot.selectedClipId }))}
			>
				{copy.sampleSmooth}
			</Button>
			{sampleEdit.processing && (
				<Button variant="tertiary" size="small" onClick={() => controller.actions.sampleEdit.cancel()}>
					{copy.cancel}
				</Button>
			)}
		</div>
	);
}
