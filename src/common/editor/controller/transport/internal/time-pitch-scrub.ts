/* SPDX-License-Identifier: AGPL-3.0-only */

interface ScrubEngine {
	getPositionFrames(): number;
	getAudioContext?(): Promise<unknown>;
	scrub?(frame: number): Promise<number>;
	seek(frame: number): number;
	endScrub?(): unknown;
}

interface Dependencies<Project> {
	readonly engine: ScrubEngine;
	getProject(): Project | null;
	blocked(): boolean;
	prepareSources(signal: AbortSignal): boolean | Promise<boolean>;
	normalizeFrame(frame: number): number;
	prepare(project: Project, abort: AbortController): Promise<unknown>;
}

interface ScrubRequest<Project> {
	readonly project: Project;
	readonly abort: AbortController;
	frame: number;
	mode: 'pending' | 'audible' | 'seek';
	pending?: Promise<number>;
}

/** Prepare once per pointer gesture; moves during preparation replace its pending grain. */
export function createTimePitchScrub<Project>(dependencies: Dependencies<Project>) {
	let active: ScrubRequest<Project> | null = null;
	const engine = dependencies.engine;
	const scrub = engine.scrub?.bind(engine);
	function cancel(): void {
		const previous = active;
		active = null;
		previous?.abort.abort();
	}
	function current(request: ScrubRequest<Project>): boolean {
		return active === request && !request.abort.signal.aborted && !dependencies.blocked()
			&& dependencies.getProject() === request.project;
	}
	function request(frame: number): number | Promise<number> {
		if (dependencies.blocked()) return engine.getPositionFrames();
		const next = dependencies.normalizeFrame(frame);
		if (!scrub) return engine.seek(next);
		const project = dependencies.getProject();
		if (project === null) throw new Error('Scrubbing requires an open project.');
		if (active && active.project === project && !active.abort.signal.aborted) {
			active.frame = next;
			if (active.mode === 'audible') return scrub(next);
			if (active.mode === 'seek') return engine.seek(next);
			return active.pending!;
		}
		cancel();
		const owned: ScrubRequest<Project> = { project, frame: next, abort: new AbortController(), mode: 'pending' };
		active = owned;
		owned.pending = prepare(owned);
		return owned.pending;
	}
	async function prepare(owned: ScrubRequest<Project>): Promise<number> {
		try {
			// Begin context activation in the initiating pointer event, before the cache await.
			const activation = engine.getAudioContext?.();
			// A seek-only gesture can finish even if audio context activation fails.
			void activation?.catch(() => undefined);
			const audible = await Promise.resolve().then(() => {
				if (!current(owned)) return false;
				const prepareCache = async (available: boolean) => {
					if (!available || !current(owned)) return false;
					await Promise.all([activation, dependencies.prepare(owned.project, owned.abort)]);
					return true;
				};
				const available = dependencies.prepareSources(owned.abort.signal);
				if (typeof available === 'boolean') return prepareCache(available);
				// The cursor follows the pointer while the original is being verified.
				void available.catch(() => undefined);
				owned.mode = 'seek';
				engine.seek(owned.frame);
				return available.then(prepareCache);
			});
			if (!current(owned)) {
				if (active === owned) cancel();
				return engine.getPositionFrames();
			}
			if (audible) {
				owned.mode = 'audible';
				return await scrub!(owned.frame);
			}
			if (owned.mode === 'seek') return engine.getPositionFrames();
			owned.mode = 'seek';
			return engine.seek(owned.frame);
		} catch (error) {
			const report = current(owned);
			if (active === owned) cancel();
			if (report) throw error;
			return engine.getPositionFrames();
		}
	}
	return Object.freeze({ request, cancel, end() { cancel(); return engine.endScrub?.(); } });
}
