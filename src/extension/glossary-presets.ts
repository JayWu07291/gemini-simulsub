/**
 * Switchable glossary presets for quick context switching across different livestreams.
 * Ships with a clean generic default ("none"); users can add, rename, edit, switch,
 * and delete their own custom presets stored strictly in chrome.storage.local.
 */

export interface GlossaryPreset {
  readonly id: string;
  readonly name: string;
  readonly content: string;
  readonly builtin?: boolean;
}

export const NONE_GLOSSARY_PRESET_ID = "none";

export const DEFAULT_GLOSSARY_PRESETS: readonly GlossaryPreset[] = [
  {
    id: NONE_GLOSSARY_PRESET_ID,
    name: "不使用詞彙表（通用）",
    content: "",
    builtin: true,
  },
];

export function normalizeGlossaryState(input: {
  glossaryPresets?: readonly GlossaryPreset[];
  activeGlossaryPresetId?: string;
  legacyGlossaryText?: string;
}): {
  glossaryPresets: GlossaryPreset[];
  activeGlossaryPresetId: string;
  glossaryText: string;
} {
  let presets: GlossaryPreset[] =
    Array.isArray(input.glossaryPresets) && input.glossaryPresets.length > 0
      ? input.glossaryPresets.map((p) => ({ ...p }))
      : DEFAULT_GLOSSARY_PRESETS.map((p) => ({ ...p }));

  if (!presets.some((p) => p.id === NONE_GLOSSARY_PRESET_ID)) {
    presets = [{ ...DEFAULT_GLOSSARY_PRESETS[0]! }, ...presets];
  }

  let activeId = input.activeGlossaryPresetId ?? NONE_GLOSSARY_PRESET_ID;

  if (!input.glossaryPresets && input.legacyGlossaryText?.trim()) {
    const migratedId = "custom-migrated";
    presets.push({
      id: migratedId,
      name: "自訂詞彙表",
      content: input.legacyGlossaryText,
    });
    activeId = migratedId;
  }

  const activePreset = presets.find((p) => p.id === activeId) ?? presets[0]!;
  return {
    glossaryPresets: presets,
    activeGlossaryPresetId: activePreset.id,
    glossaryText: activePreset.content,
  };
}

export function upsertGlossaryPreset(
  presets: readonly GlossaryPreset[],
  preset: { id: string; name: string; content: string },
): GlossaryPreset[] {
  const cleanName = preset.name.trim() || "未命名詞彙表";
  const idx = presets.findIndex((p) => p.id === preset.id);
  if (idx === -1) {
    return [...presets, { id: preset.id, name: cleanName, content: preset.content }];
  }
  const existing = presets[idx]!;
  if (existing.id === NONE_GLOSSARY_PRESET_ID) {
    return [...presets];
  }
  const updated: GlossaryPreset = {
    ...existing,
    name: cleanName,
    content: preset.content,
  };
  return presets.map((p, i) => (i === idx ? updated : p));
}

export function deleteGlossaryPreset(
  presets: readonly GlossaryPreset[],
  idToDelete: string,
): { glossaryPresets: GlossaryPreset[]; activeGlossaryPresetId: string; glossaryText: string } {
  if (idToDelete === NONE_GLOSSARY_PRESET_ID) {
    return normalizeGlossaryState({
      glossaryPresets: presets,
      activeGlossaryPresetId: NONE_GLOSSARY_PRESET_ID,
    });
  }
  const filtered = presets.filter((p) => p.id !== idToDelete);
  return normalizeGlossaryState({
    glossaryPresets: filtered,
    activeGlossaryPresetId: NONE_GLOSSARY_PRESET_ID,
  });
}
