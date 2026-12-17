import { describe, expect, it } from "vitest";
import { BilingualAligner } from "../src/core/bilingual-aligner.ts";

describe("BilingualAligner", () => {
  it("keeps orphanInputDropCount === 0 across out-of-order, late-input, and silent-output turns", () => {
    const aligner = new BilingualAligner({ agreementN: 2 });

    // Turn 1: Normal Japanese livestream utterance (interim revisions -> output -> turnComplete)
    aligner.ingest({ tMs: 1000, interimInputText: "みなさんこん" });
    aligner.ingest({ tMs: 1200, interimInputText: "みなさんこんばんは" });
    aligner.ingest({ tMs: 1400, inputText: "みなさんこんばんは！今日も配信来てくれてありがとう。" });
    aligner.ingest({ tMs: 1500, outputText: "大家晚安！" });
    aligner.ingest({ tMs: 1750, outputText: "今天也謝謝大家來看直播。" });
    aligner.ingest({ tMs: 2000, turnComplete: true });

    // Turn 2: Output arrives BEFORE input, and input arrives AFTER turnComplete (skew)
    aligner.ingest({ tMs: 3000, outputText: "這關真的太難了吧，笑死。" });
    aligner.ingest({ tMs: 3400, turnComplete: true });
    aligner.ingest({ tMs: 3600, inputText: "このステージ難しすぎるでしょ、草。" });

    // Turn 3: Orphan source utterance (model stays silent, e.g. laughter / echoTargetLanguage=false)
    aligner.ingest({ tMs: 5000, inputText: "あははは、ちょっと待って！" });
    aligner.ingest({ tMs: 5500, turnComplete: true });

    const segments = aligner.getSegments();
    const metrics = aligner.getMetrics();

    expect(metrics.orphanInputDropCount).toBe(0);
    expect(metrics.orphanSourceSegments).toBe(1);
    expect(segments).toHaveLength(3);

    expect(segments[0]!.source.committed).toContain("みなさんこんばんは");
    expect(segments[0]!.target.committed).toBe("大家晚安！今天也謝謝大家來看直播。");

    // Late input attached cleanly to segment 2!
    expect(segments[1]!.source.committed).toBe("このステージ難しすぎるでしょ、草。");
    expect(segments[1]!.target.committed).toBe("這關真的太難了吧，笑死。");

    // Orphan source kept intact in segment 3!
    expect(segments[2]!.source.committed).toBe("あははは、ちょっと待って！");
    expect(segments[2]!.target.committed).toBe("");
  });

  it("reduces committed-prefix erasures with LocalAgreement-2 vs LocalAgreement-1 on revising interim hypotheses", () => {
    const hypotheses = [
      { tMs: 100, interimInputText: "今日はゲームを" },
      { tMs: 250, interimInputText: "今日はゲームし" }, // revises last token を -> し
      { tMs: 400, interimInputText: "今日はゲームしよう" },
      { tMs: 550, interimInputText: "今日はゲームしましょう" }, // revises しよう -> しましょう
      { tMs: 700, interimInputText: "今日はゲームしましょうね" },
    ];

    const a1 = new BilingualAligner({ agreementN: 1 });
    const a2 = new BilingualAligner({ agreementN: 2 });

    for (const h of hypotheses) {
      a1.ingest(h);
      a2.ingest(h);
    }

    // Before turnComplete: n=1 suffered prefix erasures; n=2 kept committed prefix flicker-free
    expect(a1.getMetrics().sourceErasureEvents).toBeGreaterThan(0);
    expect(a2.getMetrics().sourceErasureEvents).toBe(0);

    // Provisional tail still gives instant zero-lag preview
    const seg2 = a2.getSegments()[0]!;
    expect(seg2.source.full).toBe("今日はゲームしましょうね");
    expect(seg2.source.committed).toBe("今日はゲームしましょう");
    expect(seg2.source.provisional).toBe("ね");
  });

  it("auto-splits continuous Japanese livestream monologues into paired clause segments", () => {
    const aligner = new BilingualAligner({ agreementN: 2, autoSplitLongTurns: true });

    // Continuous monologue WITHOUT turnComplete between clauses
    aligner.ingest({
      tMs: 1000,
      inputText: "えっとちょっと説明が難しいので、",
      outputText: "呃，這有點難解釋，所以總之，",
    });
    // Wait until sentence punctuation or length triggers automatic paired split
    aligner.ingest({
      tMs: 1300,
      inputText: "一旦なんとなく説明させていただくと。",
      outputText: "先讓我大概說明一下吧。",
    });
    aligner.ingest({
      tMs: 1800,
      inputText: "まずサウンドの話からね！",
      outputText: "首先從聲音的部分開始聊喔！",
    });

    const segments = aligner.getSegments();
    expect(segments.length).toBeGreaterThanOrEqual(2);
    expect(segments[0]!.isFinal).toBe(true);
    expect(segments[0]!.source.full).toContain("説明が難しいので");
    expect(segments[0]!.target.full).toContain("這有點難解釋");
    expect(segments[segments.length - 1]!.source.full).toContain("サウンド");
    expect(segments[segments.length - 1]!.target.full).toContain("聲音");
  });
});
