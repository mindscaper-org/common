/* SPDX-License-Identifier: AGPL-3.0-only */

import type { VideoVisualRetirementOptions } from './project-visual-types.ts';
import { isCurrentAssertion, type EditorProjectToken } from '../shared/lifecycle.ts';

interface VideoVisualReloadRuntime<Source, Visual> {
	readonly scope: Readonly<{
		captureCurrent(): EditorProjectToken;
		assertCurrent(token: EditorProjectToken): void;
	}>;
	findSource(sourceId: string): Source | null | undefined;
	revoke(sourceId: string, expectedMediaUrl: undefined, options: VideoVisualRetirementOptions): PromiseLike<unknown>;
	activate(source: Source): PromiseLike<Visual>;
	publish(): void;
}

/** Resource replacement must notify views before another transport event can use its retired URL. */
export async function reloadPublishedVideoVisual<Source extends Readonly<{ id: string; kind?: string }>, Visual>(
	sourceId: string,
	runtime: VideoVisualReloadRuntime<Source, Visual>,
): Promise<Visual> {
	const source = runtime.findSource(sourceId);
	if (!source || source.kind !== 'video') throw new ReferenceError(`Video source ${String(sourceId)} is missing.`);
	const token = runtime.scope.captureCurrent();
	const assertCurrent = () => runtime.scope.assertCurrent(token);
	try {
		await runtime.revoke(source.id, undefined, { retainDerivatives: true });
		assertCurrent();
		const current = runtime.findSource(sourceId);
		if (current?.kind !== 'video') throw new DOMException('The video source changed during preview reload.', 'AbortError');
		return await runtime.activate(current);
	} finally {
		if (isCurrentAssertion(assertCurrent)) runtime.publish();
	}
}
