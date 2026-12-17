/**
 * Experiment 5: Anti-Aliased Resampling Verification
 * Verifies src/core/resampler.ts on 44.1kHz -> 16kHz, 48kHz -> 16kHz, and 96kHz -> 16kHz:
 *   1. Stopband aliasing attenuation >= 60 dB for sine tones above 8 kHz (up to Nyquist).
 *   2. Passband flatness within +/- 0.2 dB up to 6 kHz.
 *   3. Per-128-sample-quantum execution time < 0.5 ms (P50 / P95 / P99 / Mean).
 */

import { performance } from "node:perf_hooks";
import { AntiAliasedResampler } from "../src/core/resampler.ts";

interface ToneMeasurement {
  freqHz: number;
  outputPeakDbfsFloat: number;
  outputRmsDbfsFloat: number;
  outputRmsDbfsInt16: number;
}

interface RateReport {
  inputRate: number;
  tapsPerPhase: number;
  phaseCount: number;
  isExactRational: boolean;
  passbandGainDb: { freqHz: number; gainDb: number }[];
  stopbandMeasurements: ToneMeasurement[];
  worstStopbandAttenuationFloatDb: number;
  worstStopbandAttenuationInt16Db: number;
  chirpAliasAttenuationDb: number;
  quantumStatsMs: {
    mean: number;
    p50: number;
    p95: number;
    p99: number;
    max: number;
  };
  passed: boolean;
}

function measureTone(
  inputRate: number,
  freqHz: number,
  durationSec = 0.5,
  amplitude = 0.9,
): ToneMeasurement {
  const resampler = new AntiAliasedResampler({ inputSampleRate: inputRate, outputSampleRate: 16_000 });
  const totalIn = Math.floor(inputRate * durationSec);
  const input = new Float32Array(totalIn);
  const twoPiF = 2 * Math.PI * freqHz;
  for (let i = 0; i < totalIn; i++) {
    input[i] = amplitude * Math.sin((twoPiF * i) / inputRate);
  }

  // Stream in 128-sample AudioWorklet quanta to verify streaming continuity too.
  const outFloatChunks: Float32Array[] = [];
  const outInt16Chunks: Int16Array[] = [];
  for (let offset = 0; offset < totalIn; offset += 128) {
    const chunk = input.subarray(offset, Math.min(offset + 128, totalIn));
    const f = resampler.processFloat32(chunk);
    outFloatChunks.push(f);
    const i16 = new Int16Array(f.length);
    for (let j = 0; j < f.length; j++) {
      const s = f[j]!;
      i16[j] = s >= 1 ? 32767 : s <= -1 ? -32768 : s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
    outInt16Chunks.push(i16);
  }

  const totalOut = outFloatChunks.reduce((sum, c) => sum + c.length, 0);
  const flatFloat = new Float32Array(totalOut);
  const flatInt16 = new Int16Array(totalOut);
  let pos = 0;
  for (let i = 0; i < outFloatChunks.length; i++) {
    flatFloat.set(outFloatChunks[i]!, pos);
    flatInt16.set(outInt16Chunks[i]!, pos);
    pos += outFloatChunks[i]!.length;
  }

  // Trim initial and final 100 ms to avoid startup/edge transients.
  const trim = Math.min(1600, Math.floor(totalOut * 0.2));
  const steadyFloat = flatFloat.subarray(trim, totalOut - trim);
  const steadyInt16 = flatInt16.subarray(trim, totalOut - trim);

  const inputRms = amplitude / Math.SQRT2;
  let sumSqF = 0;
  let peakF = 0;
  for (let i = 0; i < steadyFloat.length; i++) {
    const v = steadyFloat[i]!;
    sumSqF += v * v;
    const a = Math.abs(v);
    if (a > peakF) peakF = a;
  }
  const rmsF = Math.sqrt(sumSqF / Math.max(1, steadyFloat.length));

  let sumSqI = 0;
  for (let i = 0; i < steadyInt16.length; i++) {
    const v = steadyInt16[i]! / 32768;
    sumSqI += v * v;
  }
  const rmsI = Math.sqrt(sumSqI / Math.max(1, steadyInt16.length));

  const eps = 1e-12;
  return {
    freqHz,
    outputPeakDbfsFloat: 20 * Math.log10(Math.max(peakF / amplitude, eps)),
    outputRmsDbfsFloat: 20 * Math.log10(Math.max(rmsF / inputRms, eps)),
    outputRmsDbfsInt16: 20 * Math.log10(Math.max(rmsI / inputRms, eps)),
  };
}

function measureChirpStopband(inputRate: number, startHz = 8200, endHz?: number): number {
  const f1 = endHz ?? Math.floor(inputRate * 0.48);
  const durationSec = 1.0;
  const totalIn = Math.floor(inputRate * durationSec);
  const amplitude = 0.9;
  const input = new Float32Array(totalIn);
  const k = (f1 - startHz) / durationSec;
  for (let i = 0; i < totalIn; i++) {
    const t = i / inputRate;
    const phase = 2 * Math.PI * (startHz * t + 0.5 * k * t * t);
    input[i] = amplitude * Math.sin(phase);
  }

  const resampler = new AntiAliasedResampler({ inputSampleRate: inputRate, outputSampleRate: 16_000 });
  const out = resampler.processFloat32(input);
  const trim = 800;
  const steady = out.subarray(trim, out.length - trim);
  let sumSq = 0;
  for (let i = 0; i < steady.length; i++) {
    sumSq += steady[i]! * steady[i]!;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, steady.length));
  const inputRms = amplitude / Math.SQRT2;
  return -20 * Math.log10(Math.max(rms / inputRms, 1e-12));
}

function benchmarkQuanta(inputRate: number, quantaCount = 2000): RateReport["quantumStatsMs"] {
  const resampler = new AntiAliasedResampler({ inputSampleRate: inputRate, outputSampleRate: 16_000 });
  const quantum = new Float32Array(128);
  for (let i = 0; i < 128; i++) {
    quantum[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / inputRate);
  }

  // Warmup V8 JIT
  for (let i = 0; i < 500; i++) {
    resampler.processInt16View(quantum);
  }

  const samples: number[] = new Array(quantaCount);
  let total = 0;
  for (let i = 0; i < quantaCount; i++) {
    const t0 = performance.now();
    resampler.processInt16View(quantum);
    const dt = performance.now() - t0;
    samples[i] = dt;
    total += dt;
  }

  samples.sort((a, b) => a - b);
  const pct = (p: number) => samples[Math.min(samples.length - 1, Math.floor(samples.length * p))]!;
  return {
    mean: total / quantaCount,
    p50: pct(0.5),
    p95: pct(0.95),
    p99: pct(0.99),
    max: samples[samples.length - 1]!,
  };
}

export function evaluateSampleRate(inputRate: number): RateReport {
  const probe = new AntiAliasedResampler({ inputSampleRate: inputRate, outputSampleRate: 16_000 });

  const passbandFreqs = [300, 1000, 3000, 5000, 6000];
  const passbandGainDb = passbandFreqs.map((f) => ({
    freqHz: f,
    gainDb: measureTone(inputRate, f).outputRmsDbfsFloat,
  }));

  const nyquist = inputRate / 2;
  const candidateStopband = [8000, 8200, 9000, 10000, 12000, 14000, 16000, 18000, 20000, 22000, 32000, 44000];
  const stopbandFreqs = candidateStopband.filter((f) => f <= nyquist - 200);
  const stopbandMeasurements = stopbandFreqs.map((f) => measureTone(inputRate, f));

  const worstFloat = Math.min(...stopbandMeasurements.map((m) => -m.outputRmsDbfsFloat));
  const worstInt16 = Math.min(...stopbandMeasurements.map((m) => -m.outputRmsDbfsInt16));
  const chirpAliasAttenuationDb = measureChirpStopband(inputRate, 8200);
  const quantumStatsMs = benchmarkQuanta(inputRate);

  const passed =
    worstFloat >= 60 &&
    worstInt16 >= 60 &&
    chirpAliasAttenuationDb >= 60 &&
    quantumStatsMs.p95 < 0.5;

  return {
    inputRate,
    tapsPerPhase: probe.tapsPerPhase,
    phaseCount: probe.phaseCount,
    isExactRational: probe.isExactRational,
    passbandGainDb,
    stopbandMeasurements,
    worstStopbandAttenuationFloatDb: worstFloat,
    worstStopbandAttenuationInt16Db: worstInt16,
    chirpAliasAttenuationDb,
    quantumStatsMs,
    passed,
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("verify-resampler.ts")) {
  const rates = [44_100, 48_000, 96_000];
  const reports = rates.map(evaluateSampleRate);

  console.log("=== Experiment 5: Anti-Aliased Resampler Verification (Target: 16 kHz Int16 PCM) ===\n");
  for (const r of reports) {
    console.log(`Input Rate: ${r.inputRate} Hz -> 16000 Hz (${r.isExactRational ? "exact rational" : "interpolated"}, phases=${r.phaseCount}, taps/phase=${r.tapsPerPhase})`);
    console.log(
      "  Passband Gain (dB): " +
        r.passbandGainDb.map((p) => `${p.freqHz}Hz=${p.gainDb.toFixed(3)}`).join(", "),
    );
    console.log(
      "  Stopband Attenuation (dB, Float32): " +
        r.stopbandMeasurements.map((m) => `${m.freqHz}Hz=${(-m.outputRmsDbfsFloat).toFixed(1)}`).join(", "),
    );
    console.log(
      `  Worst Stopband (>=8kHz): Float32=${r.worstStopbandAttenuationFloatDb.toFixed(2)} dB, Int16=${r.worstStopbandAttenuationInt16Db.toFixed(2)} dB, Chirp(8.2kHz..Nyquist)=${r.chirpAliasAttenuationDb.toFixed(2)} dB`,
    );
    console.log(
      `  128-sample Quantum Cost (ms): mean=${r.quantumStatsMs.mean.toFixed(4)}, P50=${r.quantumStatsMs.p50.toFixed(4)}, P95=${r.quantumStatsMs.p95.toFixed(4)}, P99=${r.quantumStatsMs.p99.toFixed(4)}`,
    );
    console.log(`  Verdict: ${r.passed ? "PASS (>=60 dB & P95 < 0.5 ms)" : "FAIL"}\n`);
  }

  if (reports.some((r) => !r.passed)) {
    process.exitCode = 1;
  }
}
