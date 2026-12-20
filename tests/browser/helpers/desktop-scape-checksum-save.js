/* SPDX-License-Identifier: AGPL-3.0-only */

import { join } from 'node:path';

import { APP_ORIGIN, IPC, READ_CAPABILITY_PREFIX } from '../../../desktop/constants.js';
import { ReadCapabilityStore } from '../../../desktop/file-capabilities.js';
import { registerFileCapabilityIpc } from '../../../desktop/main-file-capability-ipc.mjs';
import { OriginalFileOverwriteStore } from '../../../desktop/original-file-overwrite.ts';
import { ProjectFileAssociations } from '../../../desktop/project-file-associations.ts';
import { createFinishWritePreload } from '../../../desktop/project-saving-preload.ts';
import { createProtocolHandler } from '../../../desktop/protocol.js';
import { AtomicSaveManager, SaveTargetStore } from '../../../desktop/save-targets.js';
import { acceptsFile } from '../../../desktop/validation.js';

const ROUTE_PREFIX = '/__desktop-checksum-fixture';

/** Put each file picker result on disk and use Main's actual save and scoped read ports. */
export async function installDesktopScapeChecksumSave(page, directory, { cancelReport = () => false } = {}) {
	const owner = {};
	const reads = new ReadCapabilityStore();
	const targets = new SaveTargetStore();
	const saves = new AtomicSaveManager({ targets });
	const originals = new OriginalFileOverwriteStore({ reads, targets, acceptsFile, cleanDisplayName: name => name, maximumCount: 8 });
	const associations = new ProjectFileAssociations(join(directory, 'project-associations.json'), originals);
	const archivePath = join(directory, 'Committed.sscape');
	const reportPath = join(directory, 'Committed-checksums.json');
	const purposes = [];
	const receipts = [];
	const ranges = [];
	const released = [];
	const handlers = new Map();
	registerFileCapabilityIpc({
		channels: IPC, ownerFor: () => owner, handle: (channel, handler) => { handlers.set(channel, handler); },
		desktopSmokeProbe: { resolveSavePath: () => null }, windowFor: () => null,
		dialog: { async showSaveDialog(_window, request) {
			const report = request.defaultPath.endsWith('.json');
			return report && cancelReport() ? { canceled: true } : { filePath: report ? reportPath : archivePath, canceled: false };
		} }, opaqueId: String, pendingOpenProjects: { dispatch() {} }, readCapabilities: reads,
		saveTargets: targets, saves, originalFiles: originals,
	});
	const invoke = async (channel, value) => handlers.get(channel)(null, value);
	const finish = createFinishWritePreload({ invoke }, { opaqueId: String, readDescriptor: value => value });
	const fileOperations = ['beginWrite', 'abortWrite', 'releaseSaveTarget', 'releaseOriginalFile'];
	const operations = {
		...Object.fromEntries(fileOperations.map(name => [name, value => invoke(IPC[name], value)])),
		async chooseSaveTarget(request) { purposes.push(request.purpose); return invoke(IPC.chooseSaveTarget, request); },
		writeChunk: value => invoke(IPC.writeChunk, { ...value, bytes: Uint8Array.from(value.bytes) }),
		async finishWrite({ id, readback }) {
			const receipt = await finish(id, readback);
			receipts.push(receipt);
			return receipt;
		},
		async releaseRead(id) {
			const result = await invoke(IPC.releaseRead, id);
			if (result !== true || reads.get(id) !== null) throw new Error('The Desktop read capability is still active.');
			released.push(id);
			return result;
		},
		rememberProjectFile: ({ projectId, originalId, baseline }) => associations.remember(projectId, originalId, baseline, owner),
		restoreProjectFile: id => associations.restore(id, owner),
	};
	await page.exposeBinding('callDesktopChecksumFixture', (_source, name, request) => {
		if (!Object.hasOwn(operations, name)) throw new TypeError('Unknown checksum fixture operation.');
		return operations[name](request);
	});
	const protocol = createProtocolHandler({ rendererRoot: directory, runtimeRoot: directory, readCapabilities: reads });
	await page.route(`**${ROUTE_PREFIX}${READ_CAPABILITY_PREFIX}**`, async route => {
		const request = route.request();
		const path = new URL(request.url()).pathname.slice(ROUTE_PREFIX.length);
		const range = request.headers().range;
		ranges.push(range);
		const response = await protocol(new Request(`${APP_ORIGIN}${path}`, { method: request.method(), headers: range ? { Range: range } : {} }));
		await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
	});
	await page.addInitScript(({ origin, prefix, routePrefix, names }) => {
		const nativeFetch = globalThis.fetch.bind(globalThis);
		globalThis.fetch = (input, init) => typeof input === 'string' && input.startsWith(`${origin}${prefix}`)
			? nativeFetch(`${routePrefix}${input.slice(origin.length)}`, init) : nativeFetch(input, init);
		const call = (name, value) => globalThis.callDesktopChecksumFixture(name, value);
		Object.defineProperty(globalThis, 'soundscaperDesktop', { configurable: true, value: { v1: {
			...Object.fromEntries(names.map(name => [name, value => call(name, value)])),
			writeChunk: value => call('writeChunk', { ...value, bytes: Array.from(value.bytes) }),
			finishWrite: (id, readback) => call('finishWrite', { id, readback }),
		} } });
		const state = { observe: false, sizes: [] };
		Object.defineProperty(globalThis, '__desktopChecksumBlobs', { value: state });
		globalThis.Blob = new Proxy(globalThis.Blob, {
			construct(target, arguments_, newTarget) {
				const blob = Reflect.construct(target, arguments_, newTarget);
				if (state.observe) state.sizes.push(blob.size);
				return blob;
			},
		});
	}, { origin: APP_ORIGIN, prefix: READ_CAPABILITY_PREFIX, routePrefix: ROUTE_PREFIX,
		names: [...fileOperations, 'chooseSaveTarget', 'releaseRead', 'rememberProjectFile', 'restoreProjectFile'] });
	return {
		archivePath, reportPath, purposes, receipts, ranges, released,
		async dispose() { originals.dispose(); await Promise.all([reads.dispose(), saves.dispose()]); },
	};
}
