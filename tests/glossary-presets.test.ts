import { describe, expect, it } from "vitest";
import { parseGlossary } from "../src/core/instruction.ts";
import {
  DEFAULT_GLOSSARY_PRESETS,
  NONE_GLOSSARY_PRESET_ID,
  deleteGlossaryPreset,
  normalizeGlossaryState,
  upsertGlossaryPreset,
} from "../src/extension/glossary-presets.ts";

describe("glossary presets", () => {
  it("ships with a clean generic 'none' default preset", () => {
    expect(DEFAULT_GLOSSARY_PRESETS).toHaveLength(1);
    expect(DEFAULT_GLOSSARY_PRESETS[0]!.id).toBe(NONE_GLOSSARY_PRESET_ID);
    expect(DEFAULT_GLOSSARY_PRESETS[0]!.content).toBe("");
  });

  it("migrates legacy glossaryText into a custom preset without data loss", () => {
    const state = normalizeGlossaryState({
      legacyGlossaryText: "草 = 笑死\n推し = 主推",
    });
    expect(state.activeGlossaryPresetId).toBe("custom-migrated");
    expect(state.glossaryText).toContain("草 = 笑死");
    expect(parseGlossary(state.glossaryText)).toEqual([
      { source: "草", target: "笑死" },
      { source: "推し", target: "主推" },
    ]);
  });

  it("supports creating, editing, switching, and deleting custom presets while protecting 'none'", () => {
    const initial = normalizeGlossaryState({});
    expect(initial.activeGlossaryPresetId).toBe(NONE_GLOSSARY_PRESET_ID);
    expect(initial.glossaryText).toBe("");

    const added = upsertGlossaryPreset(initial.glossaryPresets, {
      id: "custom-1",
      name: "Radio Show",
      content: "スパチャ = SC\n草 = 笑死",
    });
    const switched = normalizeGlossaryState({
      glossaryPresets: added,
      activeGlossaryPresetId: "custom-1",
    });
    expect(switched.glossaryText).toBe("スパチャ = SC\n草 = 笑死");
    expect(parseGlossary(switched.glossaryText)).toHaveLength(2);

    // Protect "none" from deletion or mutation
    const tryEditNone = upsertGlossaryPreset(added, {
      id: NONE_GLOSSARY_PRESET_ID,
      name: "Hacked",
      content: "a = b",
    });
    expect(tryEditNone.find((p) => p.id === NONE_GLOSSARY_PRESET_ID)?.content).toBe("");

    const tryDeleteNone = deleteGlossaryPreset(added, NONE_GLOSSARY_PRESET_ID);
    expect(tryDeleteNone.glossaryPresets.some((p) => p.id === NONE_GLOSSARY_PRESET_ID)).toBe(true);

    // Deleting custom preset falls back to "none"
    const afterDelete = deleteGlossaryPreset(added, "custom-1");
    expect(afterDelete.glossaryPresets.some((p) => p.id === "custom-1")).toBe(false);
    expect(afterDelete.activeGlossaryPresetId).toBe(NONE_GLOSSARY_PRESET_ID);
    expect(afterDelete.glossaryText).toBe("");
  });
});
