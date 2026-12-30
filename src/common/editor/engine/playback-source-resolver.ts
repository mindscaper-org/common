/* SPDX-License-Identifier: AGPL-3.0-only */
import type { EngineSourceResolver } from './types.ts';
import type { EngineRuntimeHost } from './runtime-types.ts';

const factories = new WeakMap<EngineRuntimeHost, EngineSourceResolver | null>();

export function capturePlaybackSourceResolver(engine: EngineRuntimeHost) {
	const factory = factories.has(engine) ? factories.get(engine)! : engine.sourceResolver;
	factories.set(engine, factory);
	engine.sourceResolver = factory?.snapshot?.() ?? factory;
}

export function setPlaybackSourceResolver(engine: EngineRuntimeHost, resolver: EngineSourceResolver | null) {
	factories.set(engine, resolver);
	capturePlaybackSourceResolver(engine);
}

export function hasStablePlaybackSourceResolver(engine: EngineRuntimeHost) {
	return engine.sourceResolver === null || typeof factories.get(engine)?.snapshot === 'function';
}

export function inheritPlaybackSourceResolver(engine: EngineRuntimeHost, candidate: EngineRuntimeHost) {
	factories.set(candidate, factories.has(engine) ? factories.get(engine)! : engine.sourceResolver);
}
