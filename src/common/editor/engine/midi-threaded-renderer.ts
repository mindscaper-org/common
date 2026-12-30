/* SPDX-License-Identifier: AGPL-3.0-only */
import { WorkerRequestBroker } from '../worker-request-broker.ts';
import { WorkerProtocolError } from '../worker-protocol.ts';
import { openMidiAudioRenderer } from './midi-audio-renderer.ts';
import { serializeMidiRenderer } from './midi-renderer-queue.ts';
import type { MidiClipData, MidiInstrument } from '../midi-model.ts';
import type { MidiAudioRenderer } from './midi-demand-source.ts';
import type { MidiRenderWorkerRequest } from './midi-render-worker.ts';
import type { MidiAudioEventTimeline } from './midi-audio-events.ts';
import { isNonArrayObject } from '../../foundation/non-array-object.ts';

export interface MidiRenderWorkerPort {
	postMessage(message: MidiRenderWorkerRequest): void;
	terminate(): void;
	addEventListener(type: string, listener: (event: MessageEvent) => void): void;
}

type MidiWorkerReplyCheck = (reply: Readonly<Record<string, unknown>>) => boolean;

/** Browser DSP stays on a dedicated worker; native DSP already runs in its isolated host. */
export async function openThreadedMidiRenderer(data: MidiClipData, instrument: MidiInstrument, sampleRate: number,
	createWorker: () => MidiRenderWorkerPort = () => new Worker(new URL('./midi-render-worker-entry.ts', import.meta.url), { type: 'module', name: 'soundscaper-midi' }),
	initialFrame = 0, channelCount?: number,
): Promise<MidiAudioRenderer> {
	const worker = createWorker();
	const broker = new WorkerRequestBroker({ timeoutMs: 30_000 });
	let sequence = 0;
	let transportFailure: Error | undefined;
	const stop = (error?: Error): void => {
		if (broker.disposed) return;
		transportFailure = error;
		broker.dispose(error);
		worker.terminate();
	};
	worker.addEventListener('message', ({ data }: MessageEvent<unknown>) => {
		if (!isRecord(data) || typeof data.id !== 'string') return;
		const request = broker.get<MidiWorkerReplyCheck>(data.id);
		if (!request) return;
		if (typeof data.error === 'string') broker.reject(data.id, new Error(data.error));
		else if (request.context?.(data)) broker.resolve(data.id, data);
		else stop(new WorkerProtocolError('MIDI synthesis worker returned an invalid response.'));
	});
	worker.addEventListener('error', () => stop(new WorkerProtocolError('MIDI synthesis worker failed.')));
	worker.addEventListener('messageerror', () => stop(new WorkerProtocolError('MIDI synthesis worker message failed.')));
	const request = <Result>(message: Omit<MidiRenderWorkerRequest, 'id'>, check: MidiWorkerReplyCheck) => {
		if (transportFailure) return Promise.reject<Result>(transportFailure);
		const id = String(++sequence);
		return broker.request<Result, MidiWorkerReplyCheck>({
			id, context: check, post: () => worker.postMessage({ id, ...message }), onTimeout: stop,
		});
	};
	try {
		if (typeof instrument !== 'string') {
			const prepared = await request<{ timeline: MidiAudioEventTimeline }>({ data, initialFrame, eventsOnly: true },
				reply => isMidiTimeline(reply.timeline));
			stop();
			return openSeekableNativeRenderer(data, instrument, sampleRate, initialFrame, prepared.timeline);
		}
		const ready = await request<{ channelCount: number }>({ data, instrument, sampleRate, initialFrame, channelCount },
			reply => reply.channelCount === 1 || reply.channelCount === 2);
		return { channelCount: ready.channelCount,
			render: (start, frames) => request<{ channels: Float32Array<ArrayBuffer>[] }>({ start, frames },
				reply => Array.isArray(reply.channels) && reply.channels.length === ready.channelCount
					&& [...reply.channels].every(plane => plane instanceof Float32Array && plane.length === frames))
				.then(result => result.channels),
			close: async () => { stop(); },
		};
	} catch (error) { stop(); throw error; }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return isNonArrayObject(value);
}

function hasMidiEventBuffers(value: unknown): value is Readonly<Record<string, unknown>> {
	return isRecord(value) && value.frames instanceof Float64Array && value.messages instanceof Uint32Array
		&& value.frames.length === value.messages.length;
}

function isMidiTimeline(value: unknown): boolean {
	return hasMidiEventBuffers(value) && (value.ports === undefined
		|| Array.isArray(value.ports) && value.ports.length > 0
			&& [...value.ports].every(port => hasMidiEventBuffers(port) && port.ports === undefined));
}

async function openSeekableNativeRenderer(data: MidiClipData, instrument: MidiInstrument, sampleRate: number, initialFrame: number, timeline: MidiAudioEventTimeline): Promise<MidiAudioRenderer> {
	const open = () => openMidiAudioRenderer(data, instrument, sampleRate, initialFrame, timeline);
	let renderer: MidiAudioRenderer | null = await open();
	const channelCount = renderer.channelCount;
	let position = initialFrame;
	const close = async (): Promise<void> => {
		const previous = renderer;
		renderer = null;
		await previous?.close();
	};
	async function render(start: number, frames: number): ReturnType<MidiAudioRenderer['render']> {
		if (start < initialFrame) throw new RangeError('MIDI read precedes its playback origin.');
		if (start < position) await close();
		if (!renderer) {
			const replacement = await open();
			if (replacement.channelCount !== channelCount) {
				await replacement.close();
				throw new Error('The native MIDI instrument changed its channel count while reopening.');
			}
			renderer = replacement;
			position = initialFrame;
		}
		// An export retains canonical history; live readers start at their separately cached seek origin.
		try {
			while (position < start) {
				const count = Math.min(1024, start - position);
				await renderer.render(position, count);
				position += count;
			}
			const output = await renderer.render(start, frames);
			position += frames;
			return output;
		} catch (error) {
			try { await close(); }
			catch (failure) {
				throw new AggregateError([error, failure], 'Failed to close the native MIDI renderer.', { cause: failure });
			}
			throw error;
		}
	}
	return serializeMidiRenderer({ channelCount, render, close });
}
