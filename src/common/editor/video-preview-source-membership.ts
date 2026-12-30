/* SPDX-License-Identifier: AGPL-3.0-only */

import { isDataPropertyDescriptor } from '../foundation/data-property-descriptor.ts';

interface Source { readonly id: unknown }
interface Project { readonly sources?: readonly Source[] }

/** Index stable source IDs for this preview build; mutable/custom inputs stay live. */
export function createVideoPreviewSourceMembership(project: Project): (sourceId: unknown) => boolean {
	const sourcesProperty = Object.getOwnPropertyDescriptor(project, 'sources');
	const sources: unknown = sourcesProperty?.value;
	if (Object.isFrozen(project) && isDataPropertyDescriptor(sourcesProperty)
		&& Array.isArray(sources) && Object.getPrototypeOf(sources) === Array.prototype
		&& Object.isFrozen(sources) && !Object.hasOwn(sources, 'some') && !Object.hasOwn(sources, Symbol.iterator)) {
		const ids = new Set<unknown>();
		let stable = true;
		for (let index = 0; index < sources.length; index++) {
			const item = Object.getOwnPropertyDescriptor(sources, index);
			const source: unknown = item?.value;
			if (!isDataPropertyDescriptor(item) || !source || typeof source !== 'object') { stable = false; break; }
			const id = Object.getOwnPropertyDescriptor(source, 'id');
			if (!isDataPropertyDescriptor(id) || id.writable || id.configurable || typeof id.value !== 'string') { stable = false; break; }
			ids.add(id.value);
		}
		if (stable) return sourceId => ids.has(sourceId);
	}
	return sourceId => Boolean(project.sources?.some(source => source.id === sourceId));
}
