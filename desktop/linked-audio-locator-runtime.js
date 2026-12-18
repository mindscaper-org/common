/* SPDX-License-Identifier: AGPL-3.0-only */

import { FileDesktopLinkedVideoLocatorRegistry } from './project-library-runtime/desktop/linked-video-locator-registry.js';
import { DesktopLinkedVideoLocatorStore } from './project-library-runtime/desktop/linked-video-locator-store.js';
import {
	registerDesktopLinkedAudioLocatorIpc, registerDesktopLinkedOriginalMaintenanceIpc,
} from './linked-audio-locator-ipc.js';

/** Shared persistence for the product-local linked-original authorities. */
export function createDesktopLinkedOriginalLocatorStore({ readCapabilities, registryPath, confirmFileSizeWarning }) {
	return new DesktopLinkedVideoLocatorStore({
		readCapabilities,
		confirmFileSizeWarning,
		reportDirectorySyncFailure: (failure) => console.warn(failure.message),
		registry: new FileDesktopLinkedVideoLocatorRegistry(registryPath),
	});
}

/** Soundscaper exposes only audio selection and audio-scoped maintenance. */
export function createDesktopLinkedAudioLocatorRuntime(options) {
	const { readCapabilities } = options;
	const store = createDesktopLinkedOriginalLocatorStore(options);
	return Object.freeze({
		dispose: () => store.dispose(),
		registerIpc: (ports) => {
			const owned = { ...ports, releaseRead: (id, owner) => readCapabilities.release(id, { owner }), store };
			registerDesktopLinkedAudioLocatorIpc(owned);
			registerDesktopLinkedOriginalMaintenanceIpc(owned, 'audio');
		},
		revokeOwner: (owner) => store.revokeOwner(owner),
	});
}
