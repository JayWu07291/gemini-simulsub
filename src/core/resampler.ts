/**
 * Pure TypeScript anti-aliased polyphase FIR resampler (zero chrome.* / DOM / Node deps).
 * Converts arbitrary input sample rates (e.g. 44.1kHz, 48kHz, 96kHz) to 16kHz Int16 PCM.
 */

export interface ResamplerOptions {
  readonly inputSampleRate: number;
  readonly outputSampleRate?: number;
  /** Low-pass cutoff as a fraction of outputSampleRate (default 0.4375 -> 7000 Hz at 16 kHz). */
  readonly cutoffRatio?: number;
  /** Kaiser window beta parameter (default 7.8 -> ~78 dB stopband attenuation). */
  readonly kaiserBeta?: number;
  /** Filter span in output-sample periods (default 40 -> ~110 taps at 44.1kHz, ~120 at 48kHz). */
  readonly outputSpan?: number;
}

const DEFAULT_OUTPUT_SAMPLE_RATE = 16_000;
const DEFAULT_CUTOFF_RATIO = 0.4375; // 7.0 kHz at 16 kHz output (transition 6..8 kHz)
const DEFAULT_KAISER_BETA = 7.8;
const DEFAULT_OUTPUT_SPAN = 40;
const MAX_EXACT_PHASES = 512;

/** Modified Bessel function of the first kind, order 0: I0(x). */
function besselI0(x: number): number {
  let sum = 1.0;
  let term = 1.0;
  const halfX = x * 0.5;
  for (let k = 1; k <= 32; k++) {
    term *= (halfX / k) * (halfX / k);
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function sinc(x: number): number {
  if (Math.abs(x) < 1e-12) return 1.0;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

export function float32ToInt16Sample(sample: number): number {
  if (sample >= 1.0) return 32767;
  if (sample <= -1.0) return -32768;
  return sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
}

export function mixToMono(channels: readonly Float32Array[], out?: Float32Array): Float32Array {
  const first = channels[0];
  if (!first) return out ?? new Float32Array(0);
  const len = first.length;
  const target = out && out.length >= len ? out : new Float32Array(len);
  const count = channels.length;
  if (count === 1) {
    target.set(first);
    return target.subarray(0, len);
  }
  const scale = 1 / count;
  for (let i = 0; i < len; i++) {
    let sum = 0;
    for (let c = 0; c < count; c++) {
      sum += channels[c]![i]!;
    }
    target[i] = sum * scale;
  }
  return target.subarray(0, len);
}

/**
 * Stateful streaming polyphase Kaiser-windowed sinc resampler.
 * Safe for AudioWorklet (128-sample quanta) and Node.js batch processing.
 */
export class AntiAliasedResampler {
  readonly inputSampleRate: number;
  readonly outputSampleRate: number;
  readonly tapsPerPhase: number;
  readonly phaseCount: number;
  readonly isExactRational: boolean;
  readonly isPassthrough: boolean;

  private readonly phaseTaps: Float32Array;
  private readonly stepRatio: number; // inputSampleRate / outputSampleRate
  private readonly rationalStepNum: number; // M = inputRate / gcd
  private readonly rationalStepDen: number; // L = outputRate / gcd

  private history: Float32Array;
  private historyLen = 0;
  private readPos = 0; // fractional input index relative to history[0] (for fallback mode)
  private intIndex = 0; // integer input index relative to history[0] (for exact rational mode)
  private phaseIndex = 0; // [0, L - 1] for exact rational mode
  private scratchFloat: Float32Array;
  private scratchInt16: Int16Array;

  constructor(options: ResamplerOptions) {
    const inRate = options.inputSampleRate;
    const outRate = options.outputSampleRate ?? DEFAULT_OUTPUT_SAMPLE_RATE;
    if (!Number.isFinite(inRate) || inRate <= 0) {
      throw new RangeError(`Invalid inputSampleRate: ${inRate}`);
    }
    if (!Number.isFinite(outRate) || outRate <= 0) {
      throw new RangeError(`Invalid outputSampleRate: ${outRate}`);
    }

    this.inputSampleRate = inRate;
    this.outputSampleRate = outRate;
    this.stepRatio = inRate / outRate;
    this.isPassthrough = Math.abs(inRate - outRate) < 1e-6;

    const cutoffRatio = options.cutoffRatio ?? DEFAULT_CUTOFF_RATIO;
    const beta = options.kaiserBeta ?? DEFAULT_KAISER_BETA;
    const outputSpan = options.outputSpan ?? DEFAULT_OUTPUT_SPAN;

    if (this.isPassthrough) {
      this.tapsPerPhase = 1;
      this.phaseCount = 1;
      this.isExactRational = true;
      this.rationalStepNum = 1;
      this.rationalStepDen = 1;
      this.phaseTaps = new Float32Array([1]);
      this.history = new Float32Array(256);
      this.scratchFloat = new Float32Array(256);
      this.scratchInt16 = new Int16Array(256);
      return;
    }

    const g = gcd(inRate, outRate);
    const M = Math.round(inRate / g);
    const L = Math.round(outRate / g);

    this.rationalStepNum = M;
    this.rationalStepDen = L;
    this.isExactRational =
      Number.isInteger(inRate) && Number.isInteger(outRate) && L <= MAX_EXACT_PHASES;
    this.phaseCount = this.isExactRational ? L : MAX_EXACT_PHASES;

    // Filter length scales with decimation ratio so transition bandwidth in Hz stays constant.
    const ratioForFilter = Math.max(1, this.stepRatio);
    const rawTaps = Math.ceil(outputSpan * ratioForFilter);
    // Keep even tap count for symmetric centering.
    this.tapsPerPhase = rawTaps % 2 === 0 ? rawTaps : rawTaps + 1;

    // Low-pass cutoff in input-sample normalized frequency (cycles / input sample).
    // For decimation (inRate > outRate): fc = cutoffRatio * outRate / inRate.
    // For upsampling (inRate < outRate): fc = cutoffRatio (relative to input Nyquist).
    const fcIn =
      inRate > outRate
        ? (cutoffRatio * outRate) / inRate
        : cutoffRatio;

    const invI0Beta = 1.0 / besselI0(beta);
    const halfTaps = this.tapsPerPhase * 0.5;
    // Center of tap window for fractional phase offset f in [0, 1):
    // input sample positions relative to center = (k - (halfTaps - 1)) - f
    // so for each phase p, f = p / phaseCount.
    const table = new Float32Array(this.phaseCount * this.tapsPerPhase);

    for (let p = 0; p < this.phaseCount; p++) {
      const frac = p / this.phaseCount;
      const base = p * this.tapsPerPhase;
      let sum = 0;
      for (let k = 0; k < this.tapsPerPhase; k++) {
        // Distance in input samples from the ideal output sample position
        const dist = k - (halfTaps - 1) - frac;
        const norm = dist / halfTaps;
        if (Math.abs(norm) >= 1.0) {
          table[base + k] = 0;
          continue;
        }
        const window = besselI0(beta * Math.sqrt(1.0 - norm * norm)) * invI0Beta;
        const h = 2.0 * fcIn * sinc(2.0 * fcIn * dist) * window;
        table[base + k] = h;
        sum += h;
      }
      // Normalize DC gain of every phase to exactly 1.0 to eliminate amplitude ripple.
      if (sum !== 0) {
        const invSum = 1.0 / sum;
        for (let k = 0; k < this.tapsPerPhase; k++) {
          table[base + k]! *= invSum;
        }
      }
    }

    this.phaseTaps = table;
    // Pre-fill half-filter zeros so group delay aligns cleanly and initial frames have context.
    this.history = new Float32Array(this.tapsPerPhase + 512);
    this.historyLen = this.tapsPerPhase - 1;
    this.intIndex = 0;
    this.phaseIndex = 0;
    this.readPos = 0;
    this.scratchFloat = new Float32Array(256);
    this.scratchInt16 = new Int16Array(256);
  }

  /** Group delay in output samples. */
  get groupDelayOutputSamples(): number {
    if (this.isPassthrough) return 0;
    return ((this.tapsPerPhase - 1) * 0.5) / this.stepRatio;
  }

  reset(): void {
    this.history.fill(0);
    this.historyLen = this.isPassthrough ? 0 : this.tapsPerPhase - 1;
    this.intIndex = 0;
    this.phaseIndex = 0;
    this.readPos = 0;
  }

  private ensureHistoryCapacity(needed: number): void {
    if (needed <= this.history.length) return;
    let nextSize = this.history.length * 2;
    while (nextSize < needed) nextSize *= 2;
    const next = new Float32Array(nextSize);
    next.set(this.history.subarray(0, this.historyLen));
    this.history = next;
  }

  private ensureScratchCapacity(maxOut: number): void {
    if (maxOut > this.scratchFloat.length) {
      let nextSize = this.scratchFloat.length * 2;
      while (nextSize < maxOut) nextSize *= 2;
      this.scratchFloat = new Float32Array(nextSize);
    }
    if (maxOut > this.scratchInt16.length) {
      let nextSize = this.scratchInt16.length * 2;
      while (nextSize < maxOut) nextSize *= 2;
      this.scratchInt16 = new Int16Array(nextSize);
    }
  }

  /**
   * Process an input Float32 chunk and return a view over the internal float scratch buffer.
   * Callers that retain the result across calls should copy it.
   */
  processFloat32View(input: Float32Array): Float32Array {
    const inLen = input.length;
    if (inLen === 0) return this.scratchFloat.subarray(0, 0);

    if (this.isPassthrough) {
      this.ensureScratchCapacity(inLen);
      this.scratchFloat.set(input);
      return this.scratchFloat.subarray(0, inLen);
    }

    const needed = this.historyLen + inLen;
    this.ensureHistoryCapacity(needed);
    this.history.set(input, this.historyLen);
    this.historyLen = needed;

    const taps = this.tapsPerPhase;
    const maxOut = Math.ceil(inLen / this.stepRatio) + 4;
    this.ensureScratchCapacity(maxOut);

    const hist = this.history;
    const phaseTaps = this.phaseTaps;
    const out = this.scratchFloat;
    let outCount = 0;

    if (this.isExactRational) {
      const M = this.rationalStepNum;
      const L = this.rationalStepDen;
      const limit = this.historyLen - taps;
      let idx = this.intIndex;
      let phase = this.phaseIndex;

      while (idx <= limit) {
        const tapBase = phase * taps;
        let acc = 0;
        for (let k = 0; k < taps; k++) {
          acc += hist[idx + k]! * phaseTaps[tapBase + k]!;
        }
        out[outCount++] = acc;

        phase += M;
        if (phase >= L) {
          const advance = (phase / L) | 0;
          idx += advance;
          phase -= advance * L;
        }
      }

      // Compact consumed history samples so buffer stays tiny and cache-hot.
      if (idx > 0) {
        const remaining = this.historyLen - idx;
        hist.copyWithin(0, idx, this.historyLen);
        this.historyLen = remaining;
        idx = 0;
      }
      this.intIndex = idx;
      this.phaseIndex = phase;
    } else {
      const step = this.stepRatio;
      const phases = this.phaseCount;
      const limit = this.historyLen - taps;
      let pos = this.readPos;

      while (pos <= limit) {
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const scaledPhase = frac * phases;
        const p0 = Math.floor(scaledPhase);
        const alpha = scaledPhase - p0;
        const p1 = p0 + 1;

        const base0 = p0 * taps;
        let acc0 = 0;
        for (let k = 0; k < taps; k++) {
          acc0 += hist[idx + k]! * phaseTaps[base0 + k]!;
        }

        if (alpha < 1e-7) {
          out[outCount++] = acc0;
        } else if (p1 < phases) {
          const base1 = p1 * taps;
          let acc1 = 0;
          for (let k = 0; k < taps; k++) {
            acc1 += hist[idx + k]! * phaseTaps[base1 + k]!;
          }
          out[outCount++] = acc0 + alpha * (acc1 - acc0);
        } else {
          // Wrap to phase 0 at idx + 1 if available; otherwise hold acc0.
          if (idx + 1 <= limit) {
            let acc1 = 0;
            for (let k = 0; k < taps; k++) {
              acc1 += hist[idx + 1 + k]! * phaseTaps[k]!;
            }
            out[outCount++] = acc0 + alpha * (acc1 - acc0);
          } else {
            out[outCount++] = acc0;
          }
        }

        pos += step;
      }

      const consume = Math.floor(pos);
      if (consume > 0) {
        const remaining = this.historyLen - consume;
        hist.copyWithin(0, consume, this.historyLen);
        this.historyLen = remaining;
        pos -= consume;
      }
      this.readPos = pos;
    }

    return out.subarray(0, outCount);
  }

  /** Process an input Float32 chunk and return a copied Float32Array. */
  processFloat32(input: Float32Array): Float32Array {
    const view = this.processFloat32View(input);
    return view.slice();
  }

  /**
   * Process an input Float32 chunk into a view of the internal Int16 scratch buffer.
   * Zero per-quantum allocations in steady state.
   */
  processInt16View(input: Float32Array): Int16Array {
    const floatView = this.processFloat32View(input);
    const len = floatView.length;
    const out = this.scratchInt16;
    for (let i = 0; i < len; i++) {
      out[i] = float32ToInt16Sample(floatView[i]!);
    }
    return out.subarray(0, len);
  }

  /** Process an input Float32 chunk and return a freshly allocated Int16Array. */
  processInt16(input: Float32Array): Int16Array {
    return this.processInt16View(input).slice();
  }
}
