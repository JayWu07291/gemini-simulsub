import { describe, expect, it } from "vitest";
import { BilingualAligner } from "../src/core/bilingual-aligner.ts";
import { CaptionEngine, wrapSubtitleLines } from "../src/core/caption-engine.ts";

describe("CaptionEngine & linguistic line-breaking", () => {
  it("respects CJK kinsoku rules and avoids starting lines with punctuation or small kana", () => {
    const lines = wrapSubtitleLines(
      "今日は本当にすごい展開になったね！みんなで一緒に最後まで応援しよう。",
      16,
      3,
    );
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < lines.length; i++) {
      expect(lines[i]!).not.toMatch(/^[、。！？っゃゅょッャュョ）」』]/);
    }
  });

  it("wraps Latin text on word boundaries without splitting words", () => {
    const lines = wrapSubtitleLines(
      "Welcome to the live simultaneous subtitle demonstration stream",
      18,
      3,
    );
    for (const line of lines) {
      expect(line).not.toMatch(/^\s|\s$/);
    }
    expect(lines.join(" ")).toContain("demonstration stream");
  });

  it("supports live bilingual <-> target-only toggle and cue expiration after hold duration", () => {
    const aligner = new BilingualAligner();
    const engine = new CaptionEngine({
      bilingual: true,
      maxVisibleCues: 2,
      finalizedHoldMs: 5000,
    });

    aligner.ingest({ tMs: 1000, inputText: "こんにちは", outputText: "你好", turnComplete: true });
    let frame = engine.update(aligner.getSegments(), 1500);
    expect(frame.cues).toHaveLength(1);
    expect(frame.cues[0]!.sourceLines).toEqual(["こんにちは"]);
    expect(frame.cues[0]!.targetLines).toEqual(["你好"]);

    // Toggle to target-only
    engine.setBilingual(false);
    frame = engine.tick(2000);
    expect(frame.bilingual).toBe(false);
    expect(frame.cues[0]!.sourceLines).toEqual([]);
    expect(frame.cues[0]!.targetLines).toEqual(["你好"]);

    // After finalizedHoldMs (5000ms past 1000ms), cue expires cleanly
    frame = engine.tick(6500);
    expect(frame.cues).toHaveLength(0);
  });

  it("balances 2-line centered wraps and enforces a strict max-2-bilingual-lines window budget", () => {
    // Balanced 2-line split avoids leaving a 1-2 char orphan on line 2
    const balanced = wrapSubtitleLines(
      "今天這場直播真的太精彩了大家一起加油到最後吧",
      18,
      2,
    );
    expect(balanced).toHaveLength(2);
    expect(Math.abs(balanced[0]!.length - balanced[1]!.length)).toBeLessThanOrEqual(4);

    const aligner = new BilingualAligner();
    const engine = new CaptionEngine({
      bilingual: true,
      maxVisibleCues: 2,
      maxTotalBilingualLines: 2,
      maxCharsPerLine: 16,
      maxLinesPerTrack: 2,
      finalizedHoldMs: 10_000,
    });

    // Two short 1-line utterances -> both fit inside the 2-bilingual-line window
    aligner.ingest({ tMs: 1000, inputText: "こんばんは！", outputText: "大家晚安！", turnComplete: true });
    aligner.ingest({ tMs: 2000, inputText: "今日もよろしく！", outputText: "今天也請多指教！", turnComplete: true });
    let frame = engine.update(aligner.getSegments(), 2100);
    expect(frame.cues).toHaveLength(2);
    const totalTargetLinesShort = frame.cues.reduce((n, c) => n + c.targetLines.length, 0);
    expect(totalTargetLinesShort).toBe(2);

    // A longer utterance that auto-wraps into 2 lines -> produces 2 interleaved paired rows
    // where each Japanese sourceLine sits directly above its corresponding Chinese targetLine
    aligner.ingest({
      tMs: 3000,
      inputText: "今日は本当にすごい展開になったね！最後まで一緒に盛り上がろう。",
      outputText: "今天這場直播的展開真的太神了！大家一起嗨到最後吧！",
      turnComplete: true,
    });
    frame = engine.update(aligner.getSegments(), 3100);
    expect(frame.cues).toHaveLength(1);
    expect(frame.rows).toHaveLength(2);
    expect(frame.rows[0]!.sourceLine.length).toBeGreaterThan(0);
    expect(frame.rows[0]!.targetLine.length).toBeGreaterThan(0);
    expect(frame.rows[1]!.sourceLine.length).toBeGreaterThan(0);
    expect(frame.rows[1]!.targetLine.length).toBeGreaterThan(0);
    expect(frame.rows[0]!.key).not.toBe(frame.rows[1]!.key);
  });
});
