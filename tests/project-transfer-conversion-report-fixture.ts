/* SPDX-License-Identifier: AGPL-3.0-only */

import type { CrossProductHandoffConversionReportV1 } from '../src/common/transfer/cross-product-handoff-conversion.ts';
import {
	CROSS_PRODUCT_HANDOFF_PROVENANCE_KEY,
	createCrossProductHandoffProvenanceFromReport,
} from '../src/common/transfer/cross-product-handoff-provenance.ts';
import { createCrossProductHandoffReportSidecar, type CrossProductHandoffReportSidecarV1 } from '../src/common/transfer/cross-product-handoff-report-sidecar.ts';
import { crossProductHandoffRootNames } from '../src/common/transfer/cross-product-handoff-root-contract.ts';
import { exportProjectTransferBundle, importProjectTransferBundle } from '../src/common/transfer/project-transfer-bundle.ts';
import { PROJECT_TRANSFER_PROTOCOL_VERSION } from '../src/common/transfer/project-transfer-handshake.ts';
import type { TransferRuntime } from '../src/common/transfer/transfer-session.ts';

export const ARCHIVE = new TextEncoder().encode('destination-family archive');
export const ENTRY_ID = 'destination-project';

export function report(entryId = ENTRY_ID): CrossProductHandoffConversionReportV1 {
	const destinationRoots = new Set(crossProductHandoffRootNames('soundscaper'));
	return {
		kind: 'cross-product-editable-copy-report',
		version: 1,
		invocationId: 'handoff-invocation',
		refused: false,
		source: {
			projectId: 'source-project', schemaFamily: 'framescaper', schemaVersion: 1,
			sha256: '1'.repeat(64),
		},
		destination: {
			projectId: entryId, schemaFamily: 'soundscaper', schemaVersion: 1,
			sha256: '2'.repeat(64),
		},
		roots: crossProductHandoffRootNames('framescaper').map((root) => ({
			root,
			disposition: destinationRoots.has(root) ? 'copy' : 'omit-with-report',
			reason: !destinationRoots.has(root)
				? 'Visual-only adjustment layers are omitted.' : 'Shared family-v1 authority is copied.',
			sourceRef: `framescaper:source-project#/${root}`,
			destinationRef: destinationRoots.has(root) ? `soundscaper:${entryId}#/${root}` : null,
			sourceSha256: '3'.repeat(64),
			destinationSha256: destinationRoots.has(root) ? '3'.repeat(64) : null,
		})),
	};
}

export function destinationRootDigests(): Readonly<Record<string, string>> {
	return Object.freeze(Object.fromEntries(report().roots.flatMap(({ root, destinationSha256 }) => (
		destinationSha256 === null ? [] : [[root, destinationSha256]]
	))));
}

export function sidecar(bytes = ARCHIVE): CrossProductHandoffReportSidecarV1 {
	return createCrossProductHandoffReportSidecar({
		entryId: ENTRY_ID,
		archive: bytes,
		report: report(),
	});
}

export function provenance(value = report()) {
	return createCrossProductHandoffProvenanceFromReport(value);
}

export function file(name: string, bytes: Uint8Array) {
	return { name, byteLength: bytes.byteLength, read: async () => bytes };
}

export function importStore() {
	return { loadProject: () => null };
}

export function importRuntime(outcome: 'imported' | 'failed'): TransferRuntime {
	return {
		exportProject: () => ({ blob: new Blob() }),
		inspectProject: () => ({
			id: ENTRY_ID, title: 'Destination', schemaFamily: 'soundscaper', schemaVersion: 1,
			featureRequirementsCompatibility: { compatible: true },
			exists: false, projectCanonicalRootSha256: destinationRootDigests(),
			projectCanonicalSha256: report().destination?.sha256,
			existingProjectCanonicalSha256: null,
			projectCrossProductHandoffProvenance: provenance(),
			existingProjectCrossProductHandoffProvenance: null,
		}),
		importProject: () => outcome === 'imported'
			? ({ project: {
				id: ENTRY_ID,
				title: 'Destination',
				opaqueExtensions: { [CROSS_PRODUCT_HANDOFF_PROVENANCE_KEY]: provenance() },
			} })
			: Promise.reject(new Error('import refused')),
		exportBundle: exportProjectTransferBundle,
		importBundle: importProjectTransferBundle,
		sendTransfer: async () => emptyProtocolReport(),
		receiveTransfer: async () => emptyProtocolReport(),
	};
}

export function emptyProtocolReport() {
	return {
		sessionId: 'session',
		protocolVersion: PROJECT_TRANSFER_PROTOCOL_VERSION,
		entryCount: 0,
		storedCount: 0,
		failedCount: 0,
		entries: [],
	};
}
