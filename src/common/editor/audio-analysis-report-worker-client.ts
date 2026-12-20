/* SPDX-License-Identifier: AGPL-3.0-only */

import { runOneShotWorkerTask, type OneShotWorkerPort } from './one-shot-worker-task.ts';
import type { AudioAnalysisReportRequest, calculateAudioAnalysisReport } from './audio-analysis-report-worker-runtime.ts';
import { isDeliveryReport } from './delivery-report.ts';

class ReportWorkerTransportError extends Error {}

/** Report jobs transfer private PCM copies and retain the rendered input for recovery. */
export async function calculateAudioAnalysisReportInWorker(
	request: AudioAnalysisReportRequest,
	client: Readonly<{ signal?: AbortSignal; workerFactory?: () => OneShotWorkerPort }> = {},
): Promise<ReturnType<typeof calculateAudioAnalysisReport>> {
	client.signal?.throwIfAborted();
	if (typeof Worker === 'function' || client.workerFactory) {
		const channels = request.channels.map(channel => channel.slice());
		try {
			const result = await runOneShotWorkerTask<unknown>({ ...request, channels },
				client.workerFactory ?? defaultWorkerFactory, { signal: client.signal, transfer: channels.map(channel => channel.buffer),
					wrapTransportError: error => error instanceof Error && error.name === 'AbortError' ? error
						: new ReportWorkerTransportError('The analysis report worker is unavailable.', { cause: error }) });
			client.signal?.throwIfAborted();
			if (!isRequestedReport(request, result)) throw new ReportWorkerTransportError('The analysis report worker returned an invalid result.');
			return freezeReport(result);
		} catch (error) {
			if (!(error instanceof ReportWorkerTransportError)) throw error;
		}
	}
	client.signal?.throwIfAborted();
	const { calculateAudioAnalysisReportCooperatively } = await import('./audio-analysis-report-worker-runtime.ts');
	return calculateAudioAnalysisReportCooperatively(request, client.signal);
}

function isRequestedReport(request: AudioAnalysisReportRequest, result: unknown): result is ReturnType<typeof calculateAudioAnalysisReport> {
	if (request.kind === 'loudness') return isDeliveryReport(result) && result.subject.format === 'loudness-measurement';
	if (!result || typeof result !== 'object' || !('type' in result) || result.type !== request.kind
		|| !('startFrame' in result) || result.startFrame !== request.range.startFrame
		|| !('endFrame' in result) || result.endFrame !== request.range.endFrame) return false;
	return request.kind === 'spectrum'
		? 'bins' in result && Array.isArray(result.bins) && 'size' in result && 'sampleRate' in result
		: 'regions' in result && Array.isArray(result.regions) && 'regionCount' in result;
}

function freezeReport<Value>(value: Value): Value {
	if (!value || typeof value !== 'object') return value;
	for (const child of Object.values(value)) freezeReport(child);
	return Object.freeze(value);
}

function defaultWorkerFactory(): OneShotWorkerPort {
	return new Worker(new URL('./audio-analysis-report-worker-entry.ts', import.meta.url), {
		type: 'module', name: 'soundscaper-analysis-report',
	}) as unknown as OneShotWorkerPort;
}
