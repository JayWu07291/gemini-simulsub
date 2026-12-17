import { describe, expect, it } from "vitest";
import { AntiAliasedResampler, mixToMono } from "../src/core/resampler.ts";
import { evaluateSampleRate } from "../experiments/verify-resampler.ts";

describe("AntiAliasedResampler", () => {
  it("passes >= 60 dB stopband aliasing attenuation and < 0.5 ms quantum budget at 44.1kHz", () => {
    const report = evaluateSampleRate(44_100);
    expect(report.worstStopbandAttenuationFloatDb).toBeGreaterThanOrEqual(60);
    expect(report.worstStopbandAttenuationInt16Db).toBeGreaterThanOrEqual(60);
    expect(report.chirpAliasAttenuationDb).toBeGreaterThanOrEqual(60);
    expect(report.quantumStatsMs.p95).toBeLessThan(0.5);
    for (const p of report.passbandGainDb) {
      expect(Math.abs(p.gainDb)).toBeLessThan(0.2);
    }
  });

  it("passes >= 60 dB stopband aliasing attenuation and < 0.5 ms quantum budget at 48kHz", () => {
    const report = evaluateSampleRate(48_000);
    expect(report.worstStopbandAttenuationFloatDb).toBeGreaterThanOrEqual(60);
    expect(report.worstStopbandAttenuationInt16Db).toBeGreaterThanOrEqual(60);
    expect(report.chirpAliasAttenuationDb).toBeGreaterThanOrEqual(60);
    expect(report.quantumStatsMs.p95).toBeLessThan(0.5);
    for (const p of report.passbandGainDb) {
      expect(Math.abs(p.gainDb)).toBeLessThan(0.2);
    }
  });

  it("passes >= 60 dB stopband aliasing attenuation and < 0.5 ms quantum budget at 96kHz", () => {
    const report = evaluateSampleRate(96_000);
    expect(report.worstStopbandAttenuationFloatDb).toBeGreaterThanOrEqual(60);
    expect(report.worstStopbandAttenuationInt16Db).toBeGreaterThanOrEqual(60);
    expect(report.chirpAliasAttenuationDb).toBeGreaterThanOrEqual(60);
    expect(report.quantumStatsMs.p95).toBeLessThan(0.5);
  });

  it("preserves exact sample count ratio over 1 second and supports 16kHz passthrough", () => {
    const r48 = new AntiAliasedResampler({ inputSampleRate: 48_000, outputSampleRate: 16_000 });
    const out48 = r48.processInt16(new Float32Array(48_000));
    expect(out48.length).toBe(16_000);

    const r441 = new AntiAliasedResampler({ inputSampleRate: 44_100, outputSampleRate: 16_000 });
    const out441 = r441.processInt16(new Float32Array(44_100));
    expect(Math.abs(out441.length - 16_000)).toBeLessThanOrEqual(2);

    const r16 = new AntiAliasedResampler({ inputSampleRate: 16_000, outputSampleRate: 16_000 });
    const src = new Float32Array([0, 0.5, -0.5, 1.0, -1.0]);
    const out16 = r16.processInt16(src);
    expect(Array.from(out16)).toEqual([0, 16384, -16384, 32767, -32768]);
  });

  it("mixes stereo Float32 channels to mono", () => {
    const mono = mixToMono([new Float32Array([1, -1, 0.5]), new Float32Array([0, 1, 0.5])]);
    expect(Array.from(mono)).toEqual([0.5, 0, 0.5]);
  });
});
