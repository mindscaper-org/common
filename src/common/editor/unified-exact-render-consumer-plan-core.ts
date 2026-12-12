/* SPDX-License-Identifier: AGPL-3.0-only */

import type { UnifiedExactRenderClipNode, UnifiedExactRenderNode, UnifiedExactRenderPlan } from './unified-exact-render-plan.ts';

/** Public generation wrappers authenticate the complete picture effect stack.
 * The visual kernel reads its member IDs to resolve adjustment ownership. */
export type ExactConsumerClipCore = Omit<UnifiedExactRenderClipNode, 'pictureState'> & Readonly<{
	readonly pictureState: Readonly<{ readonly videoEffects: readonly Readonly<{ readonly id: string }>[] }>;
}>;
export type ExactConsumerNodeCore = Exclude<UnifiedExactRenderNode, { kind: 'clip' }> | ExactConsumerClipCore;
export interface ExactConsumerPlanCore extends Pick<UnifiedExactRenderPlan,
	'strategy' | 'project' | 'format' | 'codecs' | 'timebase' | 'output' | 'tracks' | 'sources'> {
	readonly version: number;
	readonly nodes: readonly ExactConsumerNodeCore[];
}
