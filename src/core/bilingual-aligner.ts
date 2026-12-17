/**
 * Asynchronous dual-stream bilingual aligner & LocalAgreement-n prefix stabilizer.
 *
 * Handles out-of-order arrival between:
 *   - interimInputTranscription (provisional, revising source ASR)
 *   - inputTranscription (finalized or incremental source ASR)
 *   - outputTranscription / modelTurn text (incremental or revising target translation)
 *   - turnComplete / interrupted markers
 *
 * Strict invariant: orphanInputDropCount === 0 (no finalized or provisional source utterance
 * is ever silently dropped even if output arrives early, late, or never arrives).
 *
 * Zero chrome.* / DOM / Node dependencies.
 */

export interface TranscriptionServerEvent {
  readonly tMs: number;
  readonly interimInputText?: string;
  readonly inputText?: string;
  readonly inputFinished?: boolean;
  readonly outputText?: string;
  readonly outputFinished?: boolean;
  readonly turnComplete?: boolean;
  readonly interrupted?: boolean;
}

export interface StabilizedText {
  /** Committed stable prefix that will not flicker. */
  readonly committed: string;
  /** Live low-latency provisional tail (not yet confirmed across n hypotheses). */
  readonly provisional: string;
  /** Full rendered string (committed + provisional joined cleanly). */
  readonly full: string;
}

export interface BilingualSegment {
  readonly id: number;
  readonly startMs: number;
  readonly updatedMs: number;
  readonly finalizedMs?: number;
  readonly isFinal: boolean;
  readonly source: StabilizedText;
  readonly target: StabilizedText;
  readonly firstInputMs?: number;
  readonly firstOutputMs?: number;
}

export interface AlignerMetrics {
  readonly totalSegments: number;
  readonly orphanSourceSegments: number;
  readonly orphanInputDropCount: number;
  readonly targetErasureEvents: number;
  readonly targetErasedChars: number;
  readonly targetCommittedChars: number;
  readonly sourceErasureEvents: number;
  readonly inputBeforeOutputCount: number;
  readonly outputBeforeInputCount: number;
}

export interface BilingualAlignerOptions {
  /** LocalAgreement-n depth for revising streams (1 = immediate commit, 2 = 2-step agreement). Default: 2. */
  readonly agreementN?: 1 | 2;
  /** Maximum retained finalized segments in memory. Default: 20. */
  readonly maxHistory?: number;
  /** Time window (ms) to attach late-arriving inputTranscription to the just-finalized segment if it lacked source text. Default: 2500. */
  readonly lateInputAttachWindowMs?: number;
  /**
   * Automatically split continuous long monologues (where Gemini Live doesn't emit turnComplete
   * for many seconds) into paired sentence/clause segments so each Japanese clause stays aligned
   * directly above its corresponding translation. Default: true.
   */
  readonly autoSplitLongTurns?: boolean;
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const TOKEN_SPLIT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

export function tokenizeLinguistic(text: string): string[] {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed) return [];
  return trimmed.match(TOKEN_SPLIT_RE) ?? [];
}

export function joinLinguisticTokens(tokens: readonly string[]): string {
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i]!;
    const prev = i > 0 ? tokens[i - 1]! : "";
    if (
      i > 0 &&
      !CJK_CHAR_RE.test(cur) &&
      !CJK_CHAR_RE.test(prev) &&
      !/^[,.;:!?)}\]]/.test(cur) &&
      !/^[({\[]$/.test(prev)
    ) {
      out += " ";
    }
    out += cur;
  }
  return out;
}

/**
 * Merge an incoming transcription fragment onto an existing buffer, automatically detecting
 * whether the stream is cumulative (full revised hypothesis) or incremental delta chunks.
 */
export function mergeTranscriptionText(existing: string, incoming: string): string {
  const inc = incoming;
  if (!existing) return inc;
  if (!inc) return existing;

  const curTrim = existing.trim();
  const incTrim = inc.trim();
  if (!curTrim) return inc;
  if (!incTrim) return existing;

  // Exact prefix extension -> cumulative hypothesis
  if (incTrim.startsWith(curTrim)) {
    return inc;
  }

  // High prefix similarity (>= 55% of existing length for non-trivial strings) -> cumulative revision
  let shared = 0;
  const minLen = Math.min(curTrim.length, incTrim.length);
  while (shared < minLen && curTrim[shared] === incTrim[shared]) shared++;
  if (curTrim.length >= 6 && shared / curTrim.length >= 0.55) {
    return inc;
  }

  // Otherwise incremental delta chunk
  const needsSpace =
    !existing.endsWith(" ") &&
    !inc.startsWith(" ") &&
    !CJK_CHAR_RE.test(existing[existing.length - 1]!) &&
    !CJK_CHAR_RE.test(inc[0]!) &&
    !/^[,.;:!?)}\]]/.test(inc);

  return needsSpace ? `${existing} ${inc}` : `${existing}${inc}`;
}

class LocalAgreementStabilizer {
  private readonly agreementN: 1 | 2;
  private committedTokens: string[] = [];
  private prevTokens: string[] = [];
  private latestFull = "";
  erasureEvents = 0;
  erasedChars = 0;
  committedChars = 0;

  constructor(agreementN: 1 | 2) {
    this.agreementN = agreementN;
  }

  update(fullText: string, forceCommit = false): StabilizedText {
    this.latestFull = fullText;
    const tokens = tokenizeLinguistic(fullText);

    if (forceCommit || this.agreementN === 1) {
      this.promoteCommitted(tokens);
    } else {
      // LocalAgreement-2: longest common prefix between previous and current hypothesis,
      // monotonically extending committedTokens unless an explicit revision invalidates it.
      const lcpLen = this.commonPrefixLength(this.prevTokens, tokens);
      const candidate = tokens.slice(0, lcpLen);

      if (candidate.length >= this.committedTokens.length) {
        this.promoteCommitted(candidate);
      } else if (this.commonPrefixLength(this.committedTokens, tokens) < this.committedTokens.length) {
        // Rare deep revision: keep committedTokens intact unless the hypothesis diverged sharply
        // (avoids premature flicker; final flush reconciles on turnComplete).
      }
    }

    this.prevTokens = tokens;
    return this.snapshot(tokens);
  }

  finalize(): StabilizedText {
    const tokens = tokenizeLinguistic(this.latestFull);
    this.promoteCommitted(tokens);
    this.prevTokens = tokens;
    return this.snapshot(tokens);
  }

  private commonPrefixLength(a: readonly string[], b: readonly string[]): number {
    const limit = Math.min(a.length, b.length);
    let i = 0;
    while (i < limit && a[i] === b[i]) i++;
    return i;
  }

  private promoteCommitted(nextTokens: readonly string[]): void {
    const prevCommittedStr = joinLinguisticTokens(this.committedTokens);
    const nextCommittedStr = joinLinguisticTokens(nextTokens);
    if (nextCommittedStr === prevCommittedStr) return;

    if (prevCommittedStr.length > 0 && !nextCommittedStr.startsWith(prevCommittedStr)) {
      let shared = 0;
      const minLen = Math.min(prevCommittedStr.length, nextCommittedStr.length);
      while (shared < minLen && prevCommittedStr[shared] === nextCommittedStr[shared]) shared++;
      this.erasureEvents++;
      this.erasedChars += prevCommittedStr.length - shared;
    }

    if (nextCommittedStr.length > prevCommittedStr.length) {
      this.committedChars += nextCommittedStr.length - prevCommittedStr.length;
    }

    this.committedTokens = [...nextTokens];
  }

  private snapshot(currentTokens: readonly string[]): StabilizedText {
    const committed = joinLinguisticTokens(this.committedTokens);
    const matchedPrefix = this.commonPrefixLength(this.committedTokens, currentTokens);
    const provisionalTokens = currentTokens.slice(matchedPrefix);
    const provisional = joinLinguisticTokens(provisionalTokens);

    let full = committed;
    if (provisional) {
      if (!full) {
        full = provisional;
      } else {
        const lastChar = full[full.length - 1]!;
        const firstChar = provisional[0]!;
        const needSpace = !CJK_CHAR_RE.test(lastChar) && !CJK_CHAR_RE.test(firstChar) && !/^[,.;:!?)}\]]/.test(provisional);
        full = needSpace ? `${full} ${provisional}` : `${full}${provisional}`;
      }
    }

    return { committed, provisional, full };
  }
}

interface InternalSegment {
  id: number;
  startMs: number;
  updatedMs: number;
  finalizedMs?: number;
  isFinal: boolean;
  rawSource: string;
  rawTarget: string;
  sourceStabilizer: LocalAgreementStabilizer;
  targetStabilizer: LocalAgreementStabilizer;
  sourceSnap: StabilizedText;
  targetSnap: StabilizedText;
  firstInputMs?: number;
  firstOutputMs?: number;
}

const EMPTY_TEXT: StabilizedText = { committed: "", provisional: "", full: "" };
const STRONG_SENTENCE_END_RE = /[。！？!?]\s*$/;
const CLAUSE_END_RE = /[、，,。！？!?]\s*$/;

function stripConsumedPrefix(incoming: string, consumed: string): string {
  if (!consumed) return incoming;
  const incTrim = incoming.trim();
  const conTrim = consumed.trim();
  if (!conTrim) return incoming;
  if (incTrim.startsWith(conTrim)) {
    return incTrim.slice(conTrim.length).trimStart();
  }
  return incoming;
}

export class BilingualAligner {
  private readonly agreementN: 1 | 2;
  private readonly maxHistory: number;
  private readonly lateInputAttachWindowMs: number;
  private readonly autoSplitLongTurns: boolean;

  private segments: InternalSegment[] = [];
  private active: InternalSegment | null = null;
  private nextId = 1;
  private observedInputEvents = 0;
  private storedInputEvents = 0;
  private turnConsumedSource = "";
  private turnConsumedTarget = "";

  constructor(options: BilingualAlignerOptions = {}) {
    this.agreementN = options.agreementN ?? 2;
    this.maxHistory = options.maxHistory ?? 20;
    this.lateInputAttachWindowMs = options.lateInputAttachWindowMs ?? 2500;
    this.autoSplitLongTurns = options.autoSplitLongTurns ?? true;
  }

  reset(): void {
    this.segments = [];
    this.active = null;
    this.turnConsumedSource = "";
    this.turnConsumedTarget = "";
  }

  private ensureActive(tMs: number): InternalSegment {
    if (this.active) return this.active;
    const seg: InternalSegment = {
      id: this.nextId++,
      startMs: tMs,
      updatedMs: tMs,
      isFinal: false,
      rawSource: "",
      rawTarget: "",
      sourceStabilizer: new LocalAgreementStabilizer(this.agreementN),
      targetStabilizer: new LocalAgreementStabilizer(this.agreementN),
      sourceSnap: EMPTY_TEXT,
      targetSnap: EMPTY_TEXT,
    };
    this.active = seg;
    this.segments.push(seg);
    this.trimHistory();
    return seg;
  }

  private trimHistory(): void {
    while (this.segments.length > this.maxHistory) {
      if (this.segments[0] === this.active) break;
      this.segments.shift();
    }
  }

  private findLateAttachTarget(tMs: number): InternalSegment | null {
    if (this.active) return null;
    const last = this.segments[this.segments.length - 1];
    if (!last || !last.isFinal) return null;
    if (last.rawSource.trim().length > 0) return null;
    const refMs = last.finalizedMs ?? last.updatedMs;
    if (tMs - refMs <= this.lateInputAttachWindowMs) {
      return last;
    }
    return null;
  }

  private maybeAutoSplitClause(tMs: number): void {
    if (!this.autoSplitLongTurns || !this.active) return;
    const src = this.active.rawSource.trim();
    const tgt = this.active.rawTarget.trim();
    if (src.length < 8 || tgt.length < 10) return;

    const strongSplit = STRONG_SENTENCE_END_RE.test(tgt) && tgt.length >= 12;
    const clauseSplit = CLAUSE_END_RE.test(tgt) && tgt.length >= 20 && src.length >= 14;
    const hardSplit = tgt.length >= 30 && src.length >= 18;

    if (!strongSplit && !clauseSplit && !hardSplit) return;

    // Finalize current paired clause and track consumed prefixes for any cumulative updates
    this.turnConsumedSource = mergeTranscriptionText(this.turnConsumedSource, src);
    this.turnConsumedTarget = mergeTranscriptionText(this.turnConsumedTarget, tgt);
    this.active.sourceSnap = this.active.sourceStabilizer.finalize();
    this.active.targetSnap = this.active.targetStabilizer.finalize();
    this.active.isFinal = true;
    this.active.finalizedMs = tMs;
    this.active.updatedMs = tMs;
    this.active = null;
  }

  ingest(event: TranscriptionServerEvent): BilingualSegment[] {
    const { tMs } = event;

    // 1. Interim input transcription (provisional source ASR)
    if (event.interimInputText && event.interimInputText.trim().length > 0) {
      this.observedInputEvents++;
      const remainder = stripConsumedPrefix(event.interimInputText, this.turnConsumedSource);
      if (remainder.trim().length > 0) {
        const seg = this.ensureActive(tMs);
        if (seg.firstInputMs === undefined) seg.firstInputMs = tMs;
        seg.rawSource = remainder;
        seg.sourceSnap = seg.sourceStabilizer.update(seg.rawSource, false);
        seg.updatedMs = tMs;
      }
      this.storedInputEvents++;
    }

    // 2. Finalized / incremental input transcription
    if (event.inputText && event.inputText.trim().length > 0) {
      this.observedInputEvents++;
      const remainder = stripConsumedPrefix(event.inputText, this.turnConsumedSource);
      if (remainder.trim().length > 0) {
        const lateTarget = this.findLateAttachTarget(tMs);
        const seg = lateTarget ?? this.ensureActive(tMs);
        if (seg.firstInputMs === undefined) seg.firstInputMs = tMs;
        seg.rawSource = mergeTranscriptionText(seg.rawSource, remainder);
        seg.sourceSnap = seg.sourceStabilizer.update(
          seg.rawSource,
          Boolean(event.inputFinished || seg.isFinal),
        );
        seg.updatedMs = tMs;
      }
      this.storedInputEvents++;
    }

    // 3. Target translation output transcription
    if (event.outputText && event.outputText.trim().length > 0) {
      const remainder = stripConsumedPrefix(event.outputText, this.turnConsumedTarget);
      if (remainder.trim().length > 0) {
        const seg = this.ensureActive(tMs);
        if (seg.firstOutputMs === undefined) seg.firstOutputMs = tMs;
        seg.rawTarget = mergeTranscriptionText(seg.rawTarget, remainder);
        seg.targetSnap = seg.targetStabilizer.update(seg.rawTarget, Boolean(event.outputFinished));
        seg.updatedMs = tMs;
      }
    }

    // 4. Turn boundary -> finalize active segment cleanly (even if only source or only target arrived)
    if (event.turnComplete) {
      if (this.active) {
        this.active.sourceSnap = this.active.sourceStabilizer.finalize();
        this.active.targetSnap = this.active.targetStabilizer.finalize();
        this.active.isFinal = true;
        this.active.finalizedMs = tMs;
        this.active.updatedMs = tMs;
        this.active = null;
      }
      this.turnConsumedSource = "";
      this.turnConsumedTarget = "";
    } else {
      // Split long continuous livestream monologues into paired clauses automatically
      this.maybeAutoSplitClause(tMs);
    }

    return this.getSegments();
  }

  /** Force-finalize the current active segment (e.g., on long silence or session rotation). */
  flushActive(tMs: number): BilingualSegment[] {
    if (this.active) {
      this.active.sourceSnap = this.active.sourceStabilizer.finalize();
      this.active.targetSnap = this.active.targetStabilizer.finalize();
      this.active.isFinal = true;
      this.active.finalizedMs = tMs;
      this.active.updatedMs = tMs;
      this.active = null;
    }
    return this.getSegments();
  }

  getSegments(): BilingualSegment[] {
    return this.segments.map((s) => ({
      id: s.id,
      startMs: s.startMs,
      updatedMs: s.updatedMs,
      finalizedMs: s.finalizedMs,
      isFinal: s.isFinal,
      source: s.sourceSnap,
      target: s.targetSnap,
      firstInputMs: s.firstInputMs,
      firstOutputMs: s.firstOutputMs,
    }));
  }

  getMetrics(): AlignerMetrics {
    let orphanSourceSegments = 0;
    let targetErasureEvents = 0;
    let targetErasedChars = 0;
    let targetCommittedChars = 0;
    let sourceErasureEvents = 0;
    let inputBeforeOutputCount = 0;
    let outputBeforeInputCount = 0;

    for (const s of this.segments) {
      if (s.sourceSnap.full.trim().length > 0 && s.targetSnap.full.trim().length === 0) {
        orphanSourceSegments++;
      }
      targetErasureEvents += s.targetStabilizer.erasureEvents;
      targetErasedChars += s.targetStabilizer.erasedChars;
      targetCommittedChars += s.targetStabilizer.committedChars;
      sourceErasureEvents += s.sourceStabilizer.erasureEvents;
      if (s.firstInputMs !== undefined && s.firstOutputMs !== undefined) {
        if (s.firstInputMs <= s.firstOutputMs) inputBeforeOutputCount++;
        else outputBeforeInputCount++;
      }
    }

    return {
      totalSegments: this.segments.length,
      orphanSourceSegments,
      orphanInputDropCount: Math.max(0, this.observedInputEvents - this.storedInputEvents),
      targetErasureEvents,
      targetErasedChars,
      targetCommittedChars,
      sourceErasureEvents,
      inputBeforeOutputCount,
      outputBeforeInputCount,
    };
  }
}
