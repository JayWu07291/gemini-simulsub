import { describe, expect, it } from "vitest";
import {
  DEFAULT_JA_LIVESTREAM_STYLE,
  buildSystemInstructionPayload,
  buildSystemInstructionText,
  parseGlossary,
} from "../src/core/instruction.ts";

describe("instruction composer", () => {
  it("parses glossary entries with multiple delimiter styles and ignores comments", () => {
    const raw = `
      # VTuber terms
      ホロライブ = Hololive
      草 -> 笑死
      推し => 主推
      配信: 直播
      スパチャ：SC（超級留言）
      // ignored comment
      invalid line without separator
    `;
    expect(parseGlossary(raw)).toEqual([
      { source: "ホロライブ", target: "Hololive" },
      { source: "草", target: "笑死" },
      { source: "推し", target: "主推" },
      { source: "配信", target: "直播" },
      { source: "スパチャ", target: "SC（超級留言）" },
    ]);
  });

  it("omits translator preamble for dedicated translate models when no glossary/style is given", () => {
    const text = buildSystemInstructionText({
      targetLanguageCode: "zh-TW",
      isDedicatedTranslateModel: true,
    });
    expect(text).toBeUndefined();
  });

  it("includes only glossary/style for dedicated translate models", () => {
    const payload = buildSystemInstructionPayload({
      targetLanguageCode: "zh-TW",
      glossaryText: "草 = 笑死",
      styleInstruction: DEFAULT_JA_LIVESTREAM_STYLE,
      isDedicatedTranslateModel: true,
    });
    expect(payload?.parts[0].text).toContain("草 => 笑死");
    expect(payload?.parts[0].text).toContain("Japanese livestreams");
    expect(payload?.parts[0].text).not.toContain("You are a real-time simultaneous subtitle translator");
  });

  it("includes simultaneous translation rules for general Live models", () => {
    const text = buildSystemInstructionText({
      targetLanguageCode: "zh-TW",
      sourceLanguageHint: "Japanese",
      glossaryText: "配信 -> 直播",
      isDedicatedTranslateModel: false,
    });
    expect(text).toContain("Traditional Chinese (Taiwan) (zh-TW)");
    expect(text).toContain("primarily in Japanese");
    expect(text).toContain("Output ONLY the translation");
    expect(text).toContain("配信 => 直播");
  });
});
