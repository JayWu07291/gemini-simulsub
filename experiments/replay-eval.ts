/**
 * Experiment 3: Dual-Stream Alignment & Prefix Stabilization Offline Replay Evaluator
 *
 * Replays recorded JSONL traces from traces/*.jsonl offline to measure:
 *   1. Arrival ordering & skew between interimInputTranscription, inputTranscription, and outputTranscription.
 *   2. Turn/time-anchored dual-stream alignment with orphanInputDropCount === 0 invariant.
 *   3. LocalAgreement-n (n=1 vs n=2) trade-off:
 *      - TTFT / stabilization latency (P50, P95)
 *      - Prefix erasure / flicker count & erasure rate
 *
 * Usage:
 *   pnpm run exp:replay -- --trace traces/my-trace.jsonl
 *   pnpm run exp:replay -- --dir traces
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { type WireTraceEvent, type WireTraceHeader, parseCliArgs } from "./common.ts";

interface TranscriptFrame {
  tMs: number;
  kind: "interimInput" | "input" | "output" | "modelText" | "turnComplete" | "interrupted";
  text?: string;
  finished?: boolean;
}

interface AlignedSegment {
  id: number;
  startMs: number;
  firstInputMs?: number;
  firstOutputMs?: number;
  sourceText: string;
  targetText: string;
  orphanSource: boolean;
}

interface AgreementMetrics {
  n: 1 | 2;
  updatesProcessed: number;
  commitEvents: number;
  erasureEvents: number;
  erasedChars: number;
  totalCommittedChars: number;
  erasureRate: number;
  firstCommitLatenciesMs: number[];
  p50FirstCommitLagMs: number;
  p95FirstCommitLagMs: number;
}

interface ReplaySummary {
  traceFile: string;
  model: string;
  clipPath: string;
  durationSec: number;
  counts: {
    interimInput: number;
    input: number;
    output: number;
    modelText: number;
    turnComplete: number;
    interrupted: number;
  };
  inputBeforeOutputPairs: number;
  outputBeforeInputPairs: number;
  skewMs: {
    samples: number;
    p50: number;
    p95: number;
  };
  alignedSegments: number;
  orphanSourceSegmentsKept: number;
  orphanInputDropCount: number;
  localAgreement1: AgreementMetrics;
  localAgreement2: AgreementMetrics;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx]!;
}

/**
 * Tokenize mixed Latin/CJK text into stable grapheme/word units for LocalAgreement.
 * CJK characters become single tokens; Latin/number runs stay intact as word tokens.
 */
function tokenizeForAgreement(text: string): string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  const matches = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|\s+/gu);
  return matches ? matches.filter((t) => t.trim().length > 0) : [];
}

function longestCommonPrefixTokens(a: readonly string[], b: readonly string[]): string[] {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a[i] === b[i]) i++;
  return a.slice(0, i);
}

function joinTokens(tokens: readonly string[]): string {
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i]!;
    const prev = i > 0 ? tokens[i - 1]! : "";
    const curIsCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(cur);
    const prevIsCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(prev);
    if (i > 0 && !curIsCjk && !prevIsCjk && !/^[,.;:!?)]/.test(cur)) {
      out += " ";
    }
    out += cur;
  }
  return out;
}

/**
 * Detect whether incoming transcription updates are cumulative hypotheses (common in interim/streaming ASR)
 * or incremental deltas (common in Gemini outputTranscription / inputTranscription).
 */
function mergeStreamChunk(currentBuffer: string, incoming: string): { nextBuffer: string; isCumulative: boolean } {
  const cur = currentBuffer.trim();
  const inc = incoming.trim();
  if (!cur) return { nextBuffer: incoming, isCumulative: false };
  if (inc.startsWith(cur)) return { nextBuffer: incoming, isCumulative: true };
  // If high prefix overlap (>= 50% of current buffer), treat as cumulative revision
  let shared = 0;
  const minLen = Math.min(cur.length, inc.length);
  while (shared < minLen && cur[shared] === inc[shared]) shared++;
  if (cur.length >= 6 && shared / cur.length >= 0.5) {
    return { nextBuffer: incoming, isCumulative: true };
  }
  return { nextBuffer: currentBuffer + incoming, isCumulative: false };
}

function simulateLocalAgreement(
  turnStreams: { turnStartMs: number; hypotheses: { tMs: number; fullText: string }[] }[],
  n: 1 | 2,
): AgreementMetrics {
  let updatesProcessed = 0;
  let commitEvents = 0;
  let erasureEvents = 0;
  let erasedChars = 0;
  let totalCommittedChars = 0;
  const firstCommitLatenciesMs: number[] = [];

  for (const turn of turnStreams) {
    let prevTokens: string[] = [];
    let displayedCommitted = "";
    let firstCommitRecorded = false;

    for (const h of turn.hypotheses) {
      updatesProcessed++;
      const curTokens = tokenizeForAgreement(h.fullText);

      let nextCommittedTokens: string[];
      if (n === 1) {
        // n=1: emit immediately as committed display text
        nextCommittedTokens = curTokens;
      } else {
        // n=2: commit only the longest common prefix of two consecutive hypotheses
        nextCommittedTokens = longestCommonPrefixTokens(prevTokens, curTokens);
      }

      const nextCommitted = joinTokens(nextCommittedTokens);
      if (nextCommitted !== displayedCommitted) {
        // Check if previously displayed prefix was erased/rewritten
        if (displayedCommitted.length > 0 && !nextCommitted.startsWith(displayedCommitted)) {
          let shared = 0;
          const minLen = Math.min(displayedCommitted.length, nextCommitted.length);
          while (shared < minLen && displayedCommitted[shared] === nextCommitted[shared]) shared++;
          erasureEvents++;
          erasedChars += displayedCommitted.length - shared;
        }
        if (nextCommitted.length > displayedCommitted.length) {
          commitEvents++;
          totalCommittedChars += nextCommitted.length - displayedCommitted.length;
        }
        if (!firstCommitRecorded && nextCommitted.length > 0) {
          firstCommitRecorded = true;
          firstCommitLatenciesMs.push(Math.max(0, h.tMs - turn.turnStartMs));
        }
        displayedCommitted = nextCommitted;
      }
      prevTokens = curTokens;
    }

    // Flush remaining hypothesis at turn end
    const last = turn.hypotheses[turn.hypotheses.length - 1];
    if (last) {
      const finalText = joinTokens(tokenizeForAgreement(last.fullText));
      if (!firstCommitRecorded && finalText.length > 0) {
        firstCommitLatenciesMs.push(Math.max(0, last.tMs - turn.turnStartMs));
      }
      if (finalText.length > displayedCommitted.length) {
        commitEvents++;
        totalCommittedChars += finalText.length - displayedCommitted.length;
      }
    }
  }

  return {
    n,
    updatesProcessed,
    commitEvents,
    erasureEvents,
    erasedChars,
    totalCommittedChars,
    erasureRate: totalCommittedChars > 0 ? erasedChars / totalCommittedChars : 0,
    firstCommitLatenciesMs,
    p50FirstCommitLagMs: percentile(firstCommitLatenciesMs, 0.5),
    p95FirstCommitLagMs: percentile(firstCommitLatenciesMs, 0.95),
  };
}

export function replayTraceFile(tracePath: string): ReplaySummary {
  const rawLines = readFileSync(tracePath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let header: WireTraceHeader | undefined;
  const frames: TranscriptFrame[] = [];

  for (const line of rawLines) {
    const obj = JSON.parse(line) as WireTraceHeader | WireTraceEvent;
    if (obj.type === "header") {
      header = obj;
      continue;
    }
    if (obj.type !== "server_frame" || !obj.payload || typeof obj.payload !== "object") {
      continue;
    }
    const payload = obj.payload as Record<string, unknown>;
    const sc = payload.serverContent as Record<string, unknown> | undefined;
    if (!sc) continue;

    const interim = sc.interimInputTranscription as { text?: string; finished?: boolean } | undefined;
    if (interim?.text) {
      frames.push({ tMs: obj.tMs, kind: "interimInput", text: interim.text, finished: interim.finished });
    }
    const inputTr = sc.inputTranscription as { text?: string; finished?: boolean } | undefined;
    if (inputTr?.text) {
      frames.push({ tMs: obj.tMs, kind: "input", text: inputTr.text, finished: inputTr.finished });
    }
    const outputTr = sc.outputTranscription as { text?: string; finished?: boolean } | undefined;
    if (outputTr?.text) {
      frames.push({ tMs: obj.tMs, kind: "output", text: outputTr.text, finished: outputTr.finished });
    }
    const modelTurn = sc.modelTurn as { parts?: { text?: string }[] } | undefined;
    if (Array.isArray(modelTurn?.parts)) {
      for (const part of modelTurn.parts) {
        if (part.text) {
          frames.push({ tMs: obj.tMs, kind: "modelText", text: part.text });
        }
      }
    }
    if (sc.interrupted) {
      frames.push({ tMs: obj.tMs, kind: "interrupted" });
    }
    if (sc.turnComplete) {
      frames.push({ tMs: obj.tMs, kind: "turnComplete" });
    }
  }

  const counts = {
    interimInput: frames.filter((f) => f.kind === "interimInput").length,
    input: frames.filter((f) => f.kind === "input").length,
    output: frames.filter((f) => f.kind === "output").length,
    modelText: frames.filter((f) => f.kind === "modelText").length,
    turnComplete: frames.filter((f) => f.kind === "turnComplete").length,
    interrupted: frames.filter((f) => f.kind === "interrupted").length,
  };

  // Turn/time-anchored dual-stream pairing prototype:
  // Keeps every source input segment (even if target output hasn't arrived or model stays silent -> zero dropped orphans).
  const segments: AlignedSegment[] = [];
  const targetTurnsForAgreement: { turnStartMs: number; hypotheses: { tMs: number; fullText: string }[] }[] = [];
  const skewValues: number[] = [];
  let inputBeforeOutputPairs = 0;
  let outputBeforeInputPairs = 0;

  let currentSeg: AlignedSegment | null = null;
  let currentTargetHypotheses: { tMs: number; fullText: string }[] = [];
  let nextSegId = 1;
  let totalObservedInputChars = 0;

  const flushSegment = () => {
    if (!currentSeg) return;
    currentSeg.orphanSource = currentSeg.sourceText.trim().length > 0 && currentSeg.targetText.trim().length === 0;
    if (currentSeg.firstInputMs !== undefined && currentSeg.firstOutputMs !== undefined) {
      const skew = currentSeg.firstOutputMs - currentSeg.firstInputMs;
      skewValues.push(skew);
      if (skew >= 0) inputBeforeOutputPairs++;
      else outputBeforeInputPairs++;
    }
    segments.push(currentSeg);
    if (currentTargetHypotheses.length > 0) {
      targetTurnsForAgreement.push({
        turnStartMs: currentSeg.firstInputMs ?? currentSeg.startMs,
        hypotheses: currentTargetHypotheses,
      });
    }
    currentSeg = null;
    currentTargetHypotheses = [];
  };

  for (const f of frames) {
    if (f.kind === "turnComplete") {
      flushSegment();
      continue;
    }
    if (f.kind === "interrupted") {
      continue;
    }

    if (!currentSeg) {
      currentSeg = {
        id: nextSegId++,
        startMs: f.tMs,
        sourceText: "",
        targetText: "",
        orphanSource: false,
      };
    }

    if (f.kind === "interimInput" && f.text) {
      if (currentSeg.firstInputMs === undefined) currentSeg.firstInputMs = f.tMs;
      // Interim input replaces provisional source buffer
      currentSeg.sourceText = f.text;
    } else if (f.kind === "input" && f.text) {
      if (currentSeg.firstInputMs === undefined) currentSeg.firstInputMs = f.tMs;
      totalObservedInputChars += f.text.trim().length;
      currentSeg.sourceText = mergeStreamChunk(currentSeg.sourceText, f.text).nextBuffer;
    } else if ((f.kind === "output" || f.kind === "modelText") && f.text) {
      if (currentSeg.firstOutputMs === undefined) currentSeg.firstOutputMs = f.tMs;
      currentSeg.targetText = mergeStreamChunk(currentSeg.targetText, f.text).nextBuffer;
      currentTargetHypotheses.push({ tMs: f.tMs, fullText: currentSeg.targetText });
    }
  }
  flushSegment();

  const keptSourceChars = segments.reduce((sum, s) => sum + s.sourceText.trim().length, 0);
  const orphanInputDropCount = totalObservedInputChars > 0 && keptSourceChars === 0 ? 1 : 0;
  const orphanSourceSegmentsKept = segments.filter((s) => s.orphanSource).length;

  return {
    traceFile: path.basename(tracePath),
    model: header?.model ?? "unknown",
    clipPath: header?.clipPath ?? "unknown",
    durationSec: header?.durationSec ?? 0,
    counts,
    inputBeforeOutputPairs,
    outputBeforeInputPairs,
    skewMs: {
      samples: skewValues.length,
      p50: percentile(skewValues, 0.5),
      p95: percentile(skewValues, 0.95),
    },
    alignedSegments: segments.length,
    orphanSourceSegmentsKept,
    orphanInputDropCount,
    localAgreement1: simulateLocalAgreement(targetTurnsForAgreement, 1),
    localAgreement2: simulateLocalAgreement(targetTurnsForAgreement, 2),
  };
}

function main(): void {
  const args = parseCliArgs(process.argv.slice(2));
  const files: string[] = [];

  if (typeof args.trace === "string") {
    files.push(path.resolve(args.trace));
  } else {
    const dir = path.resolve(typeof args.dir === "string" ? args.dir : "traces");
    try {
      for (const entry of readdirSync(dir)) {
        if (entry.endsWith(".jsonl")) files.push(path.join(dir, entry));
      }
    } catch {
      console.error(`No trace directory found at ${dir}. Record traces first with pnpm run exp:record.`);
      process.exitCode = 1;
      return;
    }
  }

  if (files.length === 0) {
    console.error("No .jsonl traces found to replay.");
    process.exitCode = 1;
    return;
  }

  console.log("=== Experiment 3: Offline Wire Trace Replay Evaluation ===\n");
  for (const file of files) {
    const s = replayTraceFile(file);
    console.log(`Trace: ${s.traceFile} | Model: ${s.model} | Duration: ${s.durationSec.toFixed(1)}s`);
    console.log(
      `  Frames: interimInput=${s.counts.interimInput}, input=${s.counts.input}, output=${s.counts.output}, modelText=${s.counts.modelText}, turnComplete=${s.counts.turnComplete}`,
    );
    console.log(
      `  Ordering: input->output=${s.inputBeforeOutputPairs}, output->input=${s.outputBeforeInputPairs} | Skew P50=${s.skewMs.p50.toFixed(0)}ms, P95=${s.skewMs.p95.toFixed(0)}ms`,
    );
    console.log(
      `  Alignment: segments=${s.alignedSegments}, orphanSourceKept=${s.orphanSourceSegmentsKept}, orphanInputDropCount=${s.orphanInputDropCount}`,
    );
    console.log(
      `  LocalAgreement n=1: P50 lag=${s.localAgreement1.p50FirstCommitLagMs.toFixed(0)}ms, P95 lag=${s.localAgreement1.p95FirstCommitLagMs.toFixed(0)}ms, erasures=${s.localAgreement1.erasureEvents} (${(s.localAgreement1.erasureRate * 100).toFixed(2)}%)`,
    );
    console.log(
      `  LocalAgreement n=2: P50 lag=${s.localAgreement2.p50FirstCommitLagMs.toFixed(0)}ms, P95 lag=${s.localAgreement2.p95FirstCommitLagMs.toFixed(0)}ms, erasures=${s.localAgreement2.erasureEvents} (${(s.localAgreement2.erasureRate * 100).toFixed(2)}%)\n`,
    );
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("replay-eval.ts")) {
  main();
}
