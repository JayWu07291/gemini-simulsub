/**
 * Timed-text Cue / Region state machine with CJK + Latin balanced linguistic line-breaking.
 * Emits strictly interleaved BilingualRow pairs (source directly above its corresponding target)
 * capped at `maxTotalBilingualLines` (default 2) with stable keys for smooth FLIP rolling animation.
 * Zero chrome.* / DOM / Node dependencies.
 */

import type { BilingualSegment } from "./bilingual-aligner.ts";

export interface CaptionEngineOptions {
  /** Show both source and target tracks when true; target-only when false. Default: true. */
  readonly bilingual?: boolean;
  /** Maximum simultaneous visible cues in the subtitle region. Default: 2. */
  readonly maxVisibleCues?: number;
  /** Maximum total bilingual rows in the subtitle window. Default: 2. */
  readonly maxTotalBilingualLines?: number;
  /** Maximum characters per wrapped line (CJK-weighted). Default: 26. */
  readonly maxCharsPerLine?: number;
  /** Maximum lines rendered per track inside a single cue. Default: 2. */
  readonly maxLinesPerTrack?: number;
  /** How long a finalized cue remains visible during silence before fading out (ms). Default: 8000. */
  readonly finalizedHoldMs?: number;
  /** How long an active (unfinalized) cue stays alive without updates before auto-expiring (ms). Default: 15000. */
  readonly activeStaleMs?: number;
}

export interface RenderedCue {
  readonly id: number;
  readonly isFinal: boolean;
  readonly sourceLines: readonly string[];
  readonly targetLines: readonly string[];
  readonly targetCommittedLength: number;
  readonly targetCommitted: string;
  readonly targetProvisional: string;
  readonly sourceCommitted: string;
  readonly sourceProvisional: string;
  readonly updatedMs: number;
}

/**
 * One interleaved bilingual subtitle row:
 * `sourceLine` sits directly above its corresponding `targetLine`.
 * `key` stays stable across frames so CaptionView can smoothly animate Row 2 rolling up to Row 1.
 */
export interface BilingualRow {
  readonly key: string;
  readonly segmentId: number;
  readonly isFinal: boolean;
  readonly sourceLine: string;
  readonly targetLine: string;
  readonly targetCommittedChars: number;
}

export interface CaptionFrame {
  readonly bilingual: boolean;
  readonly cues: readonly RenderedCue[];
  readonly rows: readonly BilingualRow[];
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** Japanese/Chinese characters that must not start a new line (行頭禁則文字). */
const NO_LINE_START_RE = /^[、。，．！？!?,.;:：；）」』】〉》〕］｝ーっゃゅょゎッャュョヮぁぃぅぇぉァィゥェォ]/;
/** Opening brackets that should not sit orphaned at the end of a line (行末禁則文字). */
const NO_LINE_END_RE = /[（「『【〈《〔［｛]$/;
const CLAUSE_BREAK_CHAR_RE = /[、，,。！？!?\s]/;

/** Visual column width: CJK/fullwidth = 1.0, ASCII/Latin = 0.55. */
function charVisualWidth(ch: string): number {
  return CJK_RE.test(ch) || ch.charCodeAt(0) > 0x2e80 ? 1.0 : 0.55;
}

function stringVisualWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charVisualWidth(ch);
  return w;
}

function splitAtomicUnits(text: string): string[] {
  const units: string[] = [];
  let buf = "";
  for (const ch of text) {
    if (ch === " ") {
      if (buf) {
        units.push(buf);
        buf = "";
      }
      units.push(" ");
    } else if (CJK_RE.test(ch) || ch.charCodeAt(0) > 0x2e80) {
      if (buf) {
        units.push(buf);
        buf = "";
      }
      units.push(ch);
    } else {
      buf += ch;
    }
  }
  if (buf) units.push(buf);
  return units;
}

function greedyWrap(units: readonly string[], limitWidth: number): string[] {
  const lines: string[] = [];
  let current = "";
  let currentWidth = 0;

  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!;
    if (unit === " " && current.length === 0) continue;

    const unitWidth = stringVisualWidth(unit);
    const wouldExceed = current.length > 0 && currentWidth + unitWidth > limitWidth;

    if (wouldExceed) {
      if (NO_LINE_START_RE.test(unit) && currentWidth + unitWidth <= limitWidth + 1.5) {
        current += unit;
        currentWidth += unitWidth;
        continue;
      }

      let carry = "";
      if (NO_LINE_END_RE.test(current) && current.length > 1) {
        carry = current[current.length - 1]!;
        current = current.slice(0, -1);
      }

      lines.push(current.trim());
      current = carry + (unit === " " ? "" : unit);
      currentWidth = stringVisualWidth(current);
    } else {
      current += unit;
      currentWidth += unitWidth;
    }
  }
  if (current.trim().length > 0) {
    lines.push(current.trim());
  }
  return lines;
}

/**
 * Split a single string proportionally into 2 parts near `ratio` (preferring clause punctuation)
 * so a 1-line source aligns cleanly with a 2-line target (or vice versa) without losing pairing.
 */
function splitIntoTwoProportional(text: string, ratio: number): [string, string] {
  const trimmed = text.trim();
  if (trimmed.length < 6) return [trimmed, ""];

  const idealIdx = Math.max(2, Math.min(trimmed.length - 2, Math.round(trimmed.length * ratio)));
  const searchRadius = Math.max(3, Math.floor(trimmed.length * 0.25));

  // Prefer breaking right after punctuation or whitespace near idealIdx
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = Math.max(2, idealIdx - searchRadius); i <= Math.min(trimmed.length - 2, idealIdx + searchRadius); i++) {
    const ch = trimmed[i - 1]!;
    if (CLAUSE_BREAK_CHAR_RE.test(ch)) {
      const dist = Math.abs(i - idealIdx);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
  }

  let splitIdx = bestIdx !== -1 ? bestIdx : idealIdx;
  // Respect kinsoku on the second half's leading character
  while (splitIdx < trimmed.length - 1 && NO_LINE_START_RE.test(trimmed[splitIdx]!)) {
    splitIdx++;
  }

  return [trimmed.slice(0, splitIdx).trim(), trimmed.slice(splitIdx).trim()];
}

/**
 * Wrap subtitle text into balanced, linguistically clean lines (ideal for centered subtitles).
 * Respects Latin word boundaries and CJK kinsoku (禁則処理) rules.
 */
export function wrapSubtitleLines(
  rawText: string,
  maxCharsPerLine = 26,
  maxLines = 2,
): string[] {
  const text = rawText.replace(/\s+/g, " ").trim();
  if (!text) return [];
  const totalWidth = stringVisualWidth(text);
  if (totalWidth <= maxCharsPerLine) return [text];

  const units = splitAtomicUnits(text);

  if (maxLines === 2 && totalWidth <= maxCharsPerLine * 1.92) {
    const balancedLimit = Math.min(maxCharsPerLine, Math.max(Math.ceil(totalWidth * 0.54), 8));
    const balanced = greedyWrap(units, balancedLimit);
    if (balanced.length === 2) {
      return balanced;
    }
  }

  const lines = greedyWrap(units, maxCharsPerLine);
  if (lines.length > maxLines) {
    return lines.slice(lines.length - maxLines);
  }
  return lines;
}

/**
 * Convert a RenderedCue into 1 or 2 strictly paired BilingualRow entries
 * where each Japanese/source line sits directly above its corresponding translated target line.
 */
function buildPairedRowsForCue(cue: RenderedCue, bilingual: boolean): BilingualRow[] {
  const srcLines = bilingual ? [...cue.sourceLines] : [];
  const tgtLines = [...cue.targetLines];

  let pairCount = Math.max(tgtLines.length, srcLines.length);
  if (pairCount === 0) return [];

  let alignedSrc = srcLines;
  let alignedTgt = tgtLines;

  // When one track wrapped to 2 lines while the other stayed on 1 line,
  // align them proportionally so each row still has its matching upper/lower line!
  if (bilingual && tgtLines.length === 2 && srcLines.length === 1) {
    const totalTgt = tgtLines[0]!.length + tgtLines[1]!.length;
    const ratio = totalTgt > 0 ? tgtLines[0]!.length / totalTgt : 0.5;
    alignedSrc = splitIntoTwoProportional(srcLines[0]!, ratio);
    pairCount = 2;
  } else if (bilingual && srcLines.length === 2 && tgtLines.length === 1) {
    if (tgtLines[0]!.length >= 12) {
      const totalSrc = srcLines[0]!.length + srcLines[1]!.length;
      const ratio = totalSrc > 0 ? srcLines[0]!.length / totalSrc : 0.5;
      alignedTgt = splitIntoTwoProportional(tgtLines[0]!, ratio);
      pairCount = 2;
    } else {
      // Very short translation (e.g. 4-11 chars): keep as 1 clean bilingual row
      alignedSrc = [srcLines.join("")];
      alignedTgt = tgtLines;
      pairCount = 1;
    }
  }

  const rows: BilingualRow[] = [];
  let remainingCommitted =
    !cue.isFinal && cue.targetProvisional ? cue.targetCommittedLength : Infinity;

  for (let idx = 0; idx < pairCount; idx++) {
    const sLine = alignedSrc[idx] ?? "";
    const tLine = alignedTgt[idx] ?? "";
    if (!sLine && !tLine) continue;

    let committedForLine: number;
    if (!Number.isFinite(remainingCommitted) || remainingCommitted >= tLine.length) {
      committedForLine = tLine.length;
      if (Number.isFinite(remainingCommitted)) remainingCommitted -= tLine.length;
    } else if (remainingCommitted <= 0) {
      committedForLine = 0;
    } else {
      committedForLine = remainingCommitted;
      remainingCommitted = 0;
    }

    rows.push({
      key: `seg-${cue.id}-r${idx}`,
      segmentId: cue.id,
      isFinal: cue.isFinal,
      sourceLine: sLine,
      targetLine: tLine,
      targetCommittedChars: committedForLine,
    });
  }

  return rows;
}

export class CaptionEngine {
  private bilingual: boolean;
  private maxVisibleCues: number;
  private maxTotalBilingualLines: number;
  private maxCharsPerLine: number;
  private maxLinesPerTrack: number;
  private finalizedHoldMs: number;
  private activeStaleMs: number;
  private lastSegments: readonly BilingualSegment[] = [];

  constructor(options: CaptionEngineOptions = {}) {
    this.bilingual = options.bilingual ?? true;
    this.maxVisibleCues = options.maxVisibleCues ?? 2;
    this.maxTotalBilingualLines = options.maxTotalBilingualLines ?? 2;
    this.maxCharsPerLine = options.maxCharsPerLine ?? 26;
    this.maxLinesPerTrack = options.maxLinesPerTrack ?? 2;
    this.finalizedHoldMs = options.finalizedHoldMs ?? 8000;
    this.activeStaleMs = options.activeStaleMs ?? 15000;
  }

  setBilingual(bilingual: boolean): void {
    this.bilingual = bilingual;
  }

  getBilingual(): boolean {
    return this.bilingual;
  }

  setFontSizePx(fontSizePx: number): void {
    const clamped = Math.max(14, Math.min(36, fontSizePx));
    this.maxCharsPerLine = Math.max(14, Math.min(34, Math.round(520 / clamped)));
  }

  update(segments: readonly BilingualSegment[], nowMs: number): CaptionFrame {
    this.lastSegments = segments;
    return this.render(nowMs);
  }

  tick(nowMs: number): CaptionFrame {
    return this.render(nowMs);
  }

  private render(nowMs: number): CaptionFrame {
    const candidates: RenderedCue[] = [];
    const sourceMaxChars = Math.round(this.maxCharsPerLine * 1.25);

    for (const seg of this.lastSegments) {
      const hasSource = seg.source.full.trim().length > 0;
      const hasTarget = seg.target.full.trim().length > 0;
      if (!hasSource && !hasTarget) continue;
      if (!this.bilingual && !hasTarget) continue;

      const refMs = seg.isFinal ? (seg.finalizedMs ?? seg.updatedMs) : seg.updatedMs;
      const ttl = seg.isFinal ? this.finalizedHoldMs : this.activeStaleMs;
      if (nowMs - refMs > ttl) continue;

      candidates.push({
        id: seg.id,
        isFinal: seg.isFinal,
        sourceLines: this.bilingual
          ? wrapSubtitleLines(seg.source.full, sourceMaxChars, this.maxLinesPerTrack)
          : [],
        targetLines: wrapSubtitleLines(seg.target.full, this.maxCharsPerLine, this.maxLinesPerTrack),
        targetCommittedLength: seg.target.committed.length,
        sourceCommitted: seg.source.committed,
        sourceProvisional: seg.source.provisional,
        targetCommitted: seg.target.committed,
        targetProvisional: seg.target.provisional,
        updatedMs: seg.updatedMs,
      });
    }

    const selectedCuesReversed: RenderedCue[] = [];
    const selectedRowsReversed: BilingualRow[] = [];
    let usedRows = 0;

    for (let i = candidates.length - 1; i >= 0; i--) {
      if (selectedCuesReversed.length >= this.maxVisibleCues) break;
      const cue = candidates[i]!;
      const cueRows = buildPairedRowsForCue(cue, this.bilingual);
      if (cueRows.length === 0) continue;

      if (selectedCuesReversed.length === 0) {
        const capped = cueRows.slice(-this.maxTotalBilingualLines);
        selectedCuesReversed.push(cue);
        for (let r = capped.length - 1; r >= 0; r--) {
          selectedRowsReversed.push(capped[r]!);
        }
        usedRows += capped.length;
      } else if (usedRows + cueRows.length <= this.maxTotalBilingualLines) {
        selectedCuesReversed.push(cue);
        for (let r = cueRows.length - 1; r >= 0; r--) {
          selectedRowsReversed.push(cueRows[r]!);
        }
        usedRows += cueRows.length;
      } else {
        break;
      }
    }

    return {
      bilingual: this.bilingual,
      cues: selectedCuesReversed.reverse(),
      rows: selectedRowsReversed.reverse(),
    };
  }
}
