/* SPDX-License-Identifier: AGPL-3.0-only */

import type {
	FramescaperCapturePublicationMetrics,
	FramescaperCapturePublicationPlanRequest,
	FramescaperCaptureRecoveryProvenance,
} from './framescaper-capture-publication-plan.ts';
import { isNonArrayObject } from '../../../../foundation/non-array-object.ts';

export interface FramescaperCaptureReconciliationSource {
	readonly sourceId: string;
	readonly evidence: Readonly<Record<string, unknown>>;
}

export function readFramescaperCaptureReconciliationSources(
	project: Readonly<Record<string, unknown>>,
	sessionId: string,
): readonly FramescaperCaptureReconciliationSource[] {
	if (!Array.isArray(project.sources)) return Object.freeze([]);
	const sources: FramescaperCaptureReconciliationSource[] = [];
	for (const source of project.sources as unknown[]) {
		if (!isRecord(source) || typeof source.id !== 'string' || !isRecord(source.opaqueExtensions)) continue;
		const evidence = source.opaqueExtensions.framescaperCaptureV1;
		if (isRecord(evidence) && evidence.sessionId === sessionId) {
			sources.push(Object.freeze({ sourceId: source.id, evidence }));
			if (sources.length > 4) throw new Error('Framescaper capture reconciliation found too many published sources.');
		}
	}
	return Object.freeze(sources);
}

/** Restore volatile capture metadata before the project port compares the complete rebuilt target. */
export function reconcileFramescaperCapturePublicationPlan(
	request: FramescaperCapturePublicationPlanRequest,
	retained: readonly FramescaperCaptureReconciliationSource[],
): FramescaperCapturePublicationPlanRequest {
	const sources = new Map(retained.map(({ sourceId, evidence }) => [sourceId, evidence]));
	if (sources.size !== retained.length || retained.length !== request.streams.length) {
		throw new Error('Framescaper capture reconciliation requires the exact published source set.');
	}
	let provenance: FramescaperCaptureRecoveryProvenance | null = null;
	const streams = request.streams.map((stream) => {
		const { id } = stream.source;
		const evidence = typeof id === 'string' ? sources.get(id) : undefined;
		if (!evidence || evidence.sessionId !== request.sessionId || evidence.manifestSha256 !== request.manifestSha256
			|| evidence.streamId !== stream.streamId || evidence.role !== stream.role) {
			throw new Error('Framescaper capture published source evidence changed before reconciliation.');
		}
		const value = evidence.recoveryProvenance;
		if ((value !== 'live' && value !== 'recovered' && value !== 'import-as-is')
			|| (provenance !== null && provenance !== value)) {
			throw new Error('Framescaper capture published source provenance is inconsistent.');
		}
		provenance = value;
		const terminationReason = evidence.terminationReason;
		if (terminationReason !== null && typeof terminationReason !== 'string') {
			throw new Error('Framescaper capture published source termination reason is invalid.');
		}
		return { ...stream, metrics: retainedMetrics(evidence.metrics), terminationReason };
	});
	return { ...request, streams, recoveryProvenance: provenance ?? request.recoveryProvenance };
}

function retainedMetrics(value: unknown): FramescaperCapturePublicationMetrics {
	if (isRecord(value)) {
		const { confidence, droppedUnits, maximumAbsoluteDriftMicroseconds, finalDriftMicroseconds } = value;
		if ((confidence === 'exact' || confidence === 'estimated' || confidence === 'unavailable')
			&& numberOrNull(droppedUnits) && numberOrNull(maximumAbsoluteDriftMicroseconds) && numberOrNull(finalDriftMicroseconds)) {
			return { confidence, droppedUnits, maximumAbsoluteDriftMicroseconds, finalDriftMicroseconds };
		}
	}
	throw new Error('Framescaper capture published source metrics are invalid.');
}

function numberOrNull(value: unknown): value is number | null {
	return typeof value === 'number' || value === null;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return isNonArrayObject(value);
}
