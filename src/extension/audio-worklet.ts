/**
 * AudioWorkletProcessor wrapping src/core/resampler.ts.
 * Automatically adapts to Chrome AudioContext's native sampleRate (44.1kHz, 48kHz, 96kHz, etc.),
 * converts stereo/multi-channel tab audio to 16kHz mono Int16 PCM in 100ms (1600-sample) chunks,
 * and computes a lightweight RMS speech/silence gate with hangover.
 */

import { AntiAliasedResampler, mixToMono } from "../core/resampler.ts";

// Minimal AudioWorklet global ambient declarations (avoids pulling full DOM lib conflicts into worker)
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean;
}
declare function registerProcessor(
  name: string,
  processorCtor: new () => AudioWorkletProcessor,
): void;
declare const sampleRate: number;

const CHUNK_SAMPLES_16K = 1600; // 100 ms at 16 kHz
const SPEECH_RMS_THRESHOLD = 0.004; // ~ -48 dBFS (ignores near-silent floor, catches quiet speech)
const HANGOVER_CHUNKS = 18; // 1.8 s hangover after speech drops so sentence tails & VAD finish cleanly

class SimulSubCaptureProcessor extends AudioWorkletProcessor {
  private readonly resampler: AntiAliasedResampler;
  private readonly monoScratch = new Float32Array(256);
  private readonly chunkBuf = new Int16Array(CHUNK_SAMPLES_16K);
  private chunkCursor = 0;
  private hangoverRemaining = 0;
  private running = true;

  constructor() {
    super();
    this.resampler = new AntiAliasedResampler({
      inputSampleRate: sampleRate,
      outputSampleRate: 16_000,
    });

    this.port.postMessage({
      type: "ready",
      inputSampleRate: sampleRate,
      tapsPerPhase: this.resampler.tapsPerPhase,
    });

    this.port.onmessage = (event: MessageEvent) => {
      if (event.data?.type === "stop") {
        this.running = false;
      }
    };
  }

  override process(inputs: Float32Array[][]): boolean {
    if (!this.running) return false;
    const inputChannels = inputs[0];
    if (!inputChannels || inputChannels.length === 0) return true;

    const firstChannel = inputChannels[0];
    if (!firstChannel || firstChannel.length === 0) return true;

    const mono = mixToMono(inputChannels, this.monoScratch);
    const resampled = this.resampler.processInt16View(mono);

    let offset = 0;
    while (offset < resampled.length) {
      const space = CHUNK_SAMPLES_16K - this.chunkCursor;
      const take = Math.min(space, resampled.length - offset);
      this.chunkBuf.set(resampled.subarray(offset, offset + take), this.chunkCursor);
      this.chunkCursor += take;
      offset += take;

      if (this.chunkCursor === CHUNK_SAMPLES_16K) {
        this.emitChunk();
        this.chunkCursor = 0;
      }
    }

    return true;
  }

  private emitChunk(): void {
    let sumSq = 0;
    for (let i = 0; i < CHUNK_SAMPLES_16K; i++) {
      const normalized = this.chunkBuf[i]! / 32768;
      sumSq += normalized * normalized;
    }
    const rms = Math.sqrt(sumSq / CHUNK_SAMPLES_16K);

    let speaking = false;
    if (rms >= SPEECH_RMS_THRESHOLD) {
      this.hangoverRemaining = HANGOVER_CHUNKS;
      speaking = true;
    } else if (this.hangoverRemaining > 0) {
      this.hangoverRemaining--;
      speaking = true;
    }

    const out = this.chunkBuf.slice();
    const rmsDb = rms > 1e-9 ? 20 * Math.log10(rms) : -120;
    this.port.postMessage(
      {
        type: "pcm",
        buffer: out.buffer,
        speaking,
        rmsDb,
      },
      [out.buffer],
    );
  }
}

registerProcessor("simulsub-capture-processor", SimulSubCaptureProcessor);
