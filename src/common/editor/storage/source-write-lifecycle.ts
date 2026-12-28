/* SPDX-License-Identifier: AGPL-3.0-only */

import type {
	OwnedAudioSourceWriter,
} from './source-write-repository.ts';

export interface SourceWriteMaintenance {
	abortActive(): Promise<void>;
	release(): void;
}

interface ActiveSourceOperation {
	settleForMaintenance(): Promise<void>;
}

/** Fences destructive maintenance against PCM writer admission and publication. */
export class SourceWriteLifecycleCoordinator {
	readonly #active = new Map<symbol, ActiveSourceOperation>();
	#maintenanceCount = 0;

	begin(
		operation: () => PromiseLike<OwnedAudioSourceWriter> | OwnedAudioSourceWriter,
	): Promise<OwnedAudioSourceWriter> {
		this.#assertAccepting();
		const key = Symbol('active-source-writer');
		let writer: OwnedAudioSourceWriter | null = null;
		let settleBegin!: (value: OwnedAudioSourceWriter | null) => void;
		const beginSettled = new Promise<OwnedAudioSourceWriter | null>((resolve) => {
			settleBegin = resolve;
		});
		let released = false;
		let maintenanceReason: Error | null = null;
		let commitOperation: Promise<unknown> | null = null;
		let abortOperation: Promise<void> | null = null;
		let abortStarted = false;
		const release = (): void => {
			if (released) return;
			released = true;
			this.#active.delete(key);
		};
		const abortWriter = (): Promise<void> => {
			if (abortOperation) return abortOperation;
			const owned = writer;
			if (!owned || released) return Promise.resolve();
			abortStarted = true;
			const committing = commitOperation;
			return abortOperation = Promise.resolve().then(async () => {
				if (committing) {
					const [result] = await Promise.allSettled([committing]);
					if (result.status === 'fulfilled') return;
				}
				await owned.abort();
			}).then(release, (error: unknown) => {
				abortOperation = null;
				throw error;
			});
		};
		const abortForMaintenance = async (): Promise<void> => {
			maintenanceReason ??= sourceMaintenanceReason();
			writer ??= await beginSettled;
			await abortWriter();
		};
		const assertWritable = (): void => {
			if (maintenanceReason) throw maintenanceReason;
			if (abortStarted) throw new Error('The source writer is closed.');
		};
		this.#active.set(key, { settleForMaintenance: abortForMaintenance });

		return new Promise<OwnedAudioSourceWriter>((resolve) => { resolve(operation()); }).then(async (opened) => {
			writer = opened;
			settleBegin(opened);
			if (maintenanceReason) {
				try { await abortForMaintenance(); }
				catch (cleanupError) {
					throw new AggregateError(
						[maintenanceReason, cleanupError],
						'Source writer admission and maintenance cleanup both failed.',
						{ cause: maintenanceReason },
					);
				}
				throw maintenanceReason;
			}
			const managed: OwnedAudioSourceWriter = {
				stageReceipt: opened.stageReceipt,
				get framesWritten() { return opened.framesWritten; },
				async write(input, options) {
					assertWritable();
					await opened.write(input, options);
				},
				async commit(metadata, options) {
					assertWritable();
					if (commitOperation) throw new Error('The source writer is already committing.');
					const committing = opened.commit(metadata, options);
					commitOperation = committing;
					try {
						const result = await committing;
						release();
						return result;
					} finally {
						if (commitOperation === committing) commitOperation = null;
					}
				},
				abort: abortWriter,
			};
			return managed;
		}, (error: unknown) => {
			settleBegin(null);
			release();
			throw error;
		});
	}

	runPublication<Value>(operation: () => PromiseLike<Value> | Value): Promise<Value> {
		this.#assertAccepting();
		const key = Symbol('active-source-publication');
		let finish!: () => void;
		const settlement = new Promise<void>((resolve) => { finish = resolve; });
		this.#active.set(key, { settleForMaintenance: () => settlement });
		return new Promise<Value>((resolve) => { resolve(operation()); }).finally(() => {
			this.#active.delete(key);
			finish();
		});
	}

	beginMaintenance(): SourceWriteMaintenance {
		this.#maintenanceCount += 1;
		const active = [...this.#active.values()];
		let released = false;
		let settlementPromise: Promise<void> | null = null;
		return Object.freeze({
			abortActive: () => settlementPromise ??= settleSourceOperations(active).catch((error: unknown) => {
				settlementPromise = null;
				throw error;
			}),
			release: () => {
				if (released) return;
				released = true;
				this.#maintenanceCount = Math.max(0, this.#maintenanceCount - 1);
			},
		});
	}

	#assertAccepting(): void {
		if (this.#maintenanceCount) throw new Error('PCM source storage is under maintenance.');
	}
}

async function settleSourceOperations(active: readonly ActiveSourceOperation[]): Promise<void> {
	const results = await Promise.allSettled(active.map(({ settleForMaintenance }) => settleForMaintenance()));
	const errors = results
		.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
		.map(({ reason }) => reason);
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) throw new AggregateError(errors, 'One or more active PCM source operations could not be settled.');
}

function sourceMaintenanceReason(): Error {
	if (typeof DOMException === 'function') {
		return new DOMException('PCM source storage maintenance cancelled the writer.', 'AbortError');
	}
	const error = new Error('PCM source storage maintenance cancelled the writer.');
	error.name = 'AbortError';
	return error;
}
