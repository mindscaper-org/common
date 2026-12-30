/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	createReviewedEffectWorkerRuntime,
	reviewedEffectResponseTransferables,
} from './offline-worker-runtime.ts';

interface ReviewedEffectWorkerScope {
	onmessage: ((event: Readonly<{ data: unknown }>) => void) | null;
	postMessage(message: unknown, transfer?: readonly Transferable[]): void;
}

const scope = globalThis as ReviewedEffectWorkerScope;
const runtime = createReviewedEffectWorkerRuntime();
scope.onmessage = (event) => {
	void handleMessage(event.data);
};

async function handleMessage(value: unknown) {
	const response = await runtime.execute(value);
	scope.postMessage(response, reviewedEffectResponseTransferables(response));
}
