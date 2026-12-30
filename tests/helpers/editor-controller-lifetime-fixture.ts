/* SPDX-License-Identifier: AGPL-3.0-only */

import { EditorControllerLifetime } from '../../src/common/editor/controller/shared/lifecycle.ts';

export function createReadyEditorControllerLifetime(): EditorControllerLifetime {
	const lifetime = new EditorControllerLifetime();
	lifetime.markReady();
	return lifetime;
}
