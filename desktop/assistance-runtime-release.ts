/* SPDX-License-Identifier: AGPL-3.0-only */

/** Official version selection for optional runtimes, including offline verification. */

import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

import { validateAssistanceRuntimeDistribution, type AssistanceRuntimeDistributionBundle,
	type AssistanceRuntimeDistributionFamily } from './assistance-runtime-distribution.ts';
import { ASSISTANCE_RUNTIME_RELEASE_FILE } from './assistance-runtime-release-path.ts';
import { isObjectValue } from '../src/common/foundation/object-value.ts';

const PUBLIC_BASE = 'https://assets.soundscaper.org/';
const MAXIMUM_BYTES = 16 * 1024 * 1024;
export const ASSISTANCE_RUNTIME_RELEASE_PUBLIC_KEY = createPublicKey(
	'-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAOV/JR4wxuJiH3aD8UgUWNA+kvf9cFcdFP9u8/yn6KWg=\n-----END PUBLIC KEY-----\n',
);

export interface AssistanceRuntimeReleaseIdentity {
	readonly familyId: AssistanceRuntimeDistributionFamily;
	readonly runtimeVersion: string;
	readonly targetId: string;
}

export interface AssistanceRuntimeRelease {
	readonly bundle: AssistanceRuntimeDistributionBundle;
	readonly manifest: Record<string, unknown>;
	readonly bytes: Buffer;
}

function versionPath({ familyId, runtimeVersion, targetId }: AssistanceRuntimeReleaseIdentity): string {
	if (!/^[a-z][a-z0-9-]*$/u.test(familyId) || !/^[a-z\d][a-z\d._-]*$/iu.test(runtimeVersion)
		|| !/^(?:linux-(?:x64|arm64)|mac-arm64|win-(?:x64|arm64))$/u.test(targetId)) {
		throw new TypeError('Invalid runtime release identity.');
	}
	return `${familyId}/${runtimeVersion}/${targetId}`;
}

export function assistanceRuntimeReleaseKey(identity: AssistanceRuntimeReleaseIdentity): string {
	return `runtime/assistance/${versionPath(identity)}/release-v1.json`;
}

function record(value: unknown): value is Record<string, unknown> {
	return isObjectValue(value) && Object.getPrototypeOf(value) === Object.prototype;
}

export function verifyAssistanceRuntimeRelease(bytes: Buffer, identity: AssistanceRuntimeReleaseIdentity,
	publicKey: KeyObject = ASSISTANCE_RUNTIME_RELEASE_PUBLIC_KEY): AssistanceRuntimeRelease {
	if (bytes.length > MAXIMUM_BYTES) throw new RangeError('The runtime release exceeds its size limit.');
	const envelope: unknown = JSON.parse(bytes.toString('utf8'));
	if (!record(envelope) || Object.keys(envelope).length !== 2 || typeof envelope.payload !== 'string'
		|| typeof envelope.signature !== 'string' || !/^[a-z\d+/]{86}==$/iu.test(envelope.signature)
		|| !verify(null, Buffer.from(envelope.payload), publicKey, Buffer.from(envelope.signature, 'base64'))) {
		throw new Error('The runtime release signature is invalid.');
	}
	const payload: unknown = JSON.parse(envelope.payload);
	if (!record(payload) || Object.keys(payload).length !== 4 || payload.schemaVersion !== 1
		|| payload.targetId !== identity.targetId || !record(payload.manifest)) {
		throw new TypeError('The signed runtime release has an invalid target or manifest.');
	}
	const { bundles: [bundle] } = validateAssistanceRuntimeDistribution({
		schemaVersion: 1, targetId: identity.targetId, bundles: [payload.bundle],
	}, identity.targetId);
	if (bundle?.familyId !== identity.familyId || bundle.runtimeVersion !== identity.runtimeVersion
		|| bundle.files.some(({ path }) => path === ASSISTANCE_RUNTIME_RELEASE_FILE)) {
		throw new TypeError('The signed runtime release does not match the requested family and version.');
	}
	return { bundle, manifest: payload.manifest, bytes };
}

export async function fetchAssistanceRuntimeRelease(identity: AssistanceRuntimeReleaseIdentity,
	fetchImpl: typeof fetch, publicKey?: KeyObject, signal?: AbortSignal): Promise<AssistanceRuntimeRelease> {
	const timeout = AbortSignal.timeout(30_000);
	const response = await fetchImpl(PUBLIC_BASE + assistanceRuntimeReleaseKey(identity), {
		redirect: 'error', cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	if (!response.ok || response.body === null) {
		await response.body?.cancel();
		throw new Error(`The requested ${identity.familyId} runtime release is unavailable (HTTP ${response.status}).`);
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytesRead = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) return verifyAssistanceRuntimeRelease(Buffer.concat(chunks, bytesRead), identity, publicKey);
			bytesRead += chunk.value.byteLength;
			if (bytesRead > MAXIMUM_BYTES) throw new RangeError('The runtime release exceeds its size limit.');
			chunks.push(chunk.value);
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

export async function readInstalledAssistanceRuntimeRelease(runtimeRoot: string,
	identity: AssistanceRuntimeReleaseIdentity, publicKey?: KeyObject): Promise<AssistanceRuntimeRelease | null> {
	const path = versionPath(identity);
	const installedPath = identity.familyId === 'sherpa-onnx-node'
		? `sherpa-onnx/${identity.runtimeVersion}` : path;
	const receipt = await open(join(runtimeRoot, 'assistance', installedPath, ASSISTANCE_RUNTIME_RELEASE_FILE), 'r')
		.catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT') return null;
			throw error;
		});
	if (receipt === null) return null;
	try {
		const stat = await receipt.stat();
		if (!stat.isFile() || stat.size > MAXIMUM_BYTES) throw new RangeError('Invalid installed runtime release file.');
		const buffer = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await receipt.read({ buffer, offset, length: buffer.length - offset });
			if (bytesRead === 0) throw new Error('The installed runtime release changed while being read.');
			offset += bytesRead;
		}
		return verifyAssistanceRuntimeRelease(buffer, identity, publicKey);
	} finally {
		await receipt.close();
	}
}
