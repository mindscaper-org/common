/* SPDX-License-Identifier: AGPL-3.0-only */

import { isObjectValue } from '../../../foundation/object-value.ts';

export interface SourceChunkProviderDisposable {
	dispose(): PromiseLike<void> | void;
}

export interface SourceChunkProviderReplacement {
	commit(): Promise<void>;
	rollback(): Promise<void>;
}

interface CleanupFailure {
	readonly error: unknown;
	readonly order: number;
}

interface ReplacementState<Key, Value> {
	readonly detached: Map<Key, Value>;
	readonly detachedProviders: Map<Value, number>;
	finalized: boolean;
	settling: boolean;
}

export class SourceChunkProviderRegistry<Key, Value> extends Map<Key, Value> {
	readonly #cleanedProviders = new WeakSet<object>();
	readonly #cleanupFailures: CleanupFailure[] = [];
	readonly #pendingCleanups = new Set<Promise<void>>();
	#liveProviders = new Map<Value, number>();
	#activeReplacement: ReplacementState<Key, Value> | null = null;
	#retirementOrder = 0;

	constructor(entries?: Iterable<readonly [Key, Value]> | null) {
		super();
		if (entries) {
			for (const [key, value] of entries) this.set(key, value);
		}
	}

	override set(key: Key, value: Value): this {
		this.#assertMutable();
		const hadPriorValue = super.has(key);
		const priorValue = super.get(key);
		super.set(key, value);
		if (!hadPriorValue || priorValue !== value) {
			this.#retain(value);
			if (hadPriorValue) this.#release(priorValue as Value);
		}
		return this;
	}

	override delete(key: Key): boolean {
		this.#assertMutable();
		if (!super.has(key)) return false;
		const priorValue = super.get(key) as Value;
		const deleted = super.delete(key);
		if (deleted) this.#release(priorValue);
		return deleted;
	}

	override clear(): void {
		this.#assertMutable();
		const priorValues = new Set(super.values());
		super.clear();
		this.#liveProviders.clear();
		for (const value of priorValues) this.#retireIfUnreferenced(value);
	}

	async drain(): Promise<void> {
		while (this.#pendingCleanups.size > 0) {
			await Promise.all(this.#pendingCleanups);
		}
		const failures = [...this.#cleanupFailures]
			.sort((left, right) => left.order - right.order)
			.map(({ error }) => error);
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) {
			throw new AggregateError(failures, 'Multiple source chunk provider cleanup operations failed.');
		}
	}

	beginReplacement(): SourceChunkProviderReplacement {
		if (this.#activeReplacement) {
			throw new Error('A source chunk provider replacement is already active.');
		}
		const detached = new Map(super.entries());
		const replacement: ReplacementState<Key, Value> = {
			detached,
			detachedProviders: this.#liveProviders,
			finalized: false,
			settling: false,
		};
		super.clear();
		this.#liveProviders = new Map();
		this.#activeReplacement = replacement;
		return Object.freeze({
			commit: () => this.#finalizeReplacement(replacement, false),
			rollback: () => this.#finalizeReplacement(replacement, true),
		});
	}

	hasLiveProvider(value: Value): boolean {
		return this.#liveProviders.has(value);
	}

	hasDetachedOrRetiredProvider(value: Value): boolean {
		return this.#activeReplacement?.detachedProviders.has(value) === true
			|| (isObject(value) && this.#cleanedProviders.has(value));
	}

	#retain(value: Value): void {
		this.#liveProviders.set(value, (this.#liveProviders.get(value) ?? 0) + 1);
	}

	#release(value: Value): void {
		const references = this.#liveProviders.get(value)!;
		if (references > 1) {
			this.#liveProviders.set(value, references - 1);
			return;
		}
		this.#liveProviders.delete(value);
		this.#retireIfUnreferenced(value);
	}

	#isReferenced(value: Value): boolean {
		const replacement = this.#activeReplacement;
		return this.#liveProviders.has(value)
			|| Boolean(replacement && !replacement.settling && replacement.detachedProviders.has(value));
	}

	#retireIfUnreferenced(value: Value): void {
		if (!isObject(value) || this.#cleanedProviders.has(value) || this.#isReferenced(value)) return;
		this.#cleanedProviders.add(value);
		const order = this.#retirementOrder;
		this.#retirementOrder += 1;
		let cleanup: unknown;
		try {
			const dispose: unknown = Reflect.get(value, 'dispose');
			if (typeof dispose !== 'function' || this.#isReferenced(value)) {
				this.#cleanedProviders.delete(value);
				return;
			}
			cleanup = Reflect.apply(dispose, value, []);
		} catch (error) {
			this.#cleanupFailures.push({ error, order });
			return;
		}
		const trackedCleanup = Promise.resolve(cleanup).then(
			() => {
				this.#pendingCleanups.delete(trackedCleanup);
			},
			(error: unknown) => {
				this.#cleanupFailures.push({ error, order });
				this.#pendingCleanups.delete(trackedCleanup);
			},
		);
		this.#pendingCleanups.add(trackedCleanup);
	}

	async #finalizeReplacement(
		replacement: ReplacementState<Key, Value>,
		rollback: boolean,
	): Promise<void> {
		if (replacement.finalized) {
			throw new Error('This source chunk provider replacement has already been finalized.');
		}
		if (this.#activeReplacement !== replacement) {
			throw new Error('This source chunk provider replacement is no longer active.');
		}
		replacement.finalized = true;
		replacement.settling = true;
		if (rollback) {
			this.#retireStagedProviders(replacement.detachedProviders);
			for (const [key, value] of replacement.detached) {
				super.set(key, value);
				this.#retain(value);
			}
		} else {
			for (const value of new Set(replacement.detached.values())) this.#retireIfUnreferenced(value);
		}
		replacement.detached.clear();
		replacement.detachedProviders.clear();
		this.#activeReplacement = null;
		await this.drain();
	}

	#retireStagedProviders(detachedProviders: ReadonlyMap<Value, number>): void {
		const stagedValues = new Set(super.values());
		super.clear();
		this.#liveProviders.clear();
		for (const value of stagedValues) {
			if (!detachedProviders.has(value)) this.#retireIfUnreferenced(value);
		}
	}

	#assertMutable(): void {
		if (this.#activeReplacement?.settling) {
			throw new Error('Source chunk providers cannot change while a replacement is settling.');
		}
	}
}

function isObject(value: unknown): value is object {
	return (isObjectValue(value)) || typeof value === 'function';
}
