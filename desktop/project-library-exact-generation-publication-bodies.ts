/* SPDX-License-Identifier: AGPL-3.0-only */

import type { DatabaseSync } from 'node:sqlite';
import type { FramescaperDesktopProjectLibraryPaths } from
	'./framescaper-project-library-contract.ts';
import { framescaperDesktopExactConfiguredBodies as configuredBodies } from './project-library-exact-generation-body-configuration.ts';
import { framescaperDesktopProjectLibraryExactGenerationMetadataRevision as metadataRevision } from './project-library-exact-generation-database.ts';
import type { FramescaperDesktopProjectLibraryExactGenerationConfiguration } from './project-library-exact-generation-main.ts';
import {
	assertFramescaperDesktopExactCurrentDocument as assertCurrentDocument,
	assertFramescaperDesktopExactExpectedProject as assertExpected,
	framescaperDesktopExactGenerationProject as exactGenerationProject,
	framescaperDesktopExactMediaPath as mediaPath,
	framescaperDesktopExactStoredExpectedProject as expectedProjectRecord,
	readFramescaperDesktopExactProjectRow as readRow,
	type FramescaperDesktopExactBodyDescriptor,
	type FramescaperDesktopExactPublication,
} from './project-library-exact-generation-storage.ts';
import { verifyProjectLibraryNativeBody } from './project-library-native-body-materialization.ts';
import { DesktopProjectWriteFenceConflict, type DesktopProjectWriteFences } from './project-library-write-fence.ts';
import { isObjectValue } from '../src/common/foundation/object-value.ts';

const BEGIN_FIELDS = ['publicationId', 'expectedMetadataRevision', 'expectedProject', 'project', 'bodies'] as const;
const FENCED_BEGIN_FIELDS = [...BEGIN_FIELDS, 'expectedDocument', 'writeFence'] as const;

interface PublicationValueReaders {
	readonly closedRecord: <const Field extends string>(value: unknown, fields: readonly Field[], label: string)
	=> Readonly<Record<Field, unknown>>;
	readonly nonNegative: (value: unknown, label: string) => number;
	readonly exactPublicationId: (value: unknown) => string;
	readonly sha256: (value: string) => string;
}

export async function prepareExactGenerationPublication(options: Readonly<{
	value: unknown;
	configuration: FramescaperDesktopProjectLibraryExactGenerationConfiguration;
	database: DatabaseSync;
	paths: Readonly<FramescaperDesktopProjectLibraryPaths>;
	writeFences: DesktopProjectWriteFences;
	maximumChunkBytes: number;
}>, { closedRecord, nonNegative, exactPublicationId, sha256 }: PublicationValueReaders): Promise<Readonly<{
	publication: FramescaperDesktopExactPublication;
	admission: Readonly<Record<string, unknown>>;
}> | null> {
	const { value, configuration, database, paths, writeFences, maximumChunkBytes } = options;
	const fenced = isObjectValue(value) && Object.hasOwn(value, 'writeFence');
	const record = closedRecord(value, fenced ? FENCED_BEGIN_FIELDS : BEGIN_FIELDS, `${configuration.label} publication begin`);
	const publicationId = exactPublicationId(record.publicationId);
	const expectedMetadataRevision = nonNegative(record.expectedMetadataRevision, 'metadata revision');
	if (expectedMetadataRevision !== metadataRevision(database)) {
		throw new Error(`${configuration.label} metadata revision failed compare-and-swap`);
	}
	const projectValue = structuredClone(record.project);
	configuration.validateProject(projectValue);
	const project = exactGenerationProject(projectValue, configuration.label);
	const expectedProject = expectedProjectRecord(record.expectedProject, configuration.label);
	if (fenced && (record.expectedDocument === null || record.expectedProject === null)) throw new TypeError('Fenced Framescaper publication requires an exact expected document.');
	const expectedDocument = fenced ? structuredClone(record.expectedDocument) : null;
	if (expectedDocument !== null) configuration.validateProject(expectedDocument);
	const writeFence = fenced ? record.writeFence as string : null;
	try { if (writeFence !== null) writeFences.assertCurrent(String(project.id), writeFence); }
	catch (error) { if (expectedDocument !== null && error instanceof DesktopProjectWriteFenceConflict) return null; throw error; }
	const current = readRow(database, String(project.id));
	try { assertExpected(current, expectedProject, configuration.label); }
	catch (error) { if (expectedDocument !== null) return null; throw error; }
	if (expectedDocument !== null) {
		try { assertCurrentDocument(paths, current, expectedDocument); }
		catch (error) { if (error instanceof DesktopProjectWriteFenceConflict) return null; throw error; }
	}
	if (current && project.revision <= nonNegative(current.project_revision, 'project revision')) {
		throw new Error(`${configuration.label} publication requires a strictly higher project revision`);
	}
	const document = JSON.stringify(project);
	const bodies = configuredBodies(configuration, project, sha256(document), record.bodies);
	const { offsets, admission } = await admitExactPublicationBodies(paths, bodies, publicationId, maximumChunkBytes);
	return Object.freeze({
		publication: {
			publicationId, expectedMetadataRevision, expectedProject, expectedDocument, writeFence,
			project, document, bodies, chunks: bodies.map(() => []), offsets,
		},
		admission,
	});
}

async function admitExactPublicationBodies(
	paths: Readonly<FramescaperDesktopProjectLibraryPaths>,
	bodies: readonly Readonly<FramescaperDesktopExactBodyDescriptor>[],
	publicationId: string,
	maximumChunkBytes: number,
): Promise<Readonly<{ offsets: number[]; admission: Readonly<Record<string, unknown>> }>> {
	const requiredBodyIndexes: number[] = [];
	const offsets: number[] = [];
	for (const [bodyIndex, body] of bodies.entries()) {
		try {
			await verifyProjectLibraryNativeBody(mediaPath(paths, body), body);
			offsets.push(body.byteLength);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			requiredBodyIndexes.push(bodyIndex);
			offsets.push(0);
		}
	}
	return Object.freeze({
		offsets,
		admission: Object.freeze({
			publicationId, maximumChunkBytes, bodyCount: bodies.length,
			requiredBodyIndexes: Object.freeze(requiredBodyIndexes),
		}),
	});
}
