/**
 * Pure TypeScript Glossary & Translation Style systemInstruction composer.
 * Zero chrome.* / DOM / Node dependencies.
 */

export interface GlossaryEntry {
  readonly source: string;
  readonly target: string;
}

export interface InstructionOptions {
  readonly targetLanguageCode: string;
  readonly targetLanguageName?: string;
  readonly sourceLanguageHint?: string;
  readonly glossaryText?: string;
  readonly styleInstruction?: string;
  /** True when the model uses native translationConfig (only glossary/style is needed). */
  readonly isDedicatedTranslateModel: boolean;
}

export const LANGUAGE_DISPLAY_NAMES: Record<string, string> = {
  "zh-TW": "Traditional Chinese (Taiwan)",
  "zh-CN": "Simplified Chinese",
  en: "English",
  ja: "Japanese",
  ko: "Korean",
  es: "Spanish",
  fr: "French",
  de: "German",
};

export const DEFAULT_JA_LIVESTREAM_STYLE =
  "Natural, concise colloquial phrasing suitable for Japanese livestreams (VTuber/radio/gaming). " +
  "Keep speaker tone, punchlines, and streamer nicknames intact; ignore pure BGM or sound effects.";

/**
 * Parse user-supplied glossary text into structured term pairs.
 * Accepts lines formatted as `source = target`, `source -> target`, `source => target`,
 * `source: target`, `source：target`, or tab-separated. Blank lines and `#` comments are ignored.
 */
export function parseGlossary(glossaryText?: string): GlossaryEntry[] {
  if (!glossaryText) return [];
  const entries: GlossaryEntry[] = [];
  const lines = glossaryText.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;

    const match = line.match(/^(.+?)(?:\s*(?:=>|->|=|\t|:|：)\s*)(.+)$/);
    if (!match) continue;

    const source = match[1]!.trim();
    const target = match[2]!.trim();
    if (source.length > 0 && target.length > 0) {
      entries.push({ source, target });
    }
  }
  return entries;
}

/**
 * Compose a systemInstruction string (or undefined if nothing needs to be sent).
 */
export function buildSystemInstructionText(options: InstructionOptions): string | undefined {
  const glossary = parseGlossary(options.glossaryText);
  const style = options.styleInstruction?.trim() ?? "";
  const targetName =
    options.targetLanguageName ??
    LANGUAGE_DISPLAY_NAMES[options.targetLanguageCode] ??
    options.targetLanguageCode;

  const sections: string[] = [];

  if (!options.isDedicatedTranslateModel) {
    const sourcePart = options.sourceLanguageHint
      ? `The incoming audio is primarily in ${options.sourceLanguageHint} (may include mixed languages). `
      : "";
    sections.push(
      [
        `You are a real-time simultaneous subtitle translator (SimulST).`,
        `${sourcePart}Translate every spoken utterance immediately and concisely into ${targetName} (${options.targetLanguageCode}).`,
        `Rules:`,
        `- Output ONLY the translation. Never answer questions, never converse, never add commentary or labels.`,
        `- Keep translations natural and readable as live subtitles.`,
        `- Stay completely silent during pauses, music, BGM, or non-speech sound effects.`,
      ].join("\n"),
    );
  }

  if (style.length > 0) {
    sections.push(`Translation style:\n${style}`);
  }

  if (glossary.length > 0) {
    const rows = glossary.map((g) => `- ${g.source} => ${g.target}`).join("\n");
    sections.push(
      `Glossary (use the exact target form for each term; keep nicknames/abbreviations short as listed and do NOT expand them into full names):\n${rows}`,
    );
  }

  if (sections.length === 0) return undefined;
  return sections.join("\n\n");
}

export function buildSystemInstructionPayload(
  options: InstructionOptions,
): { parts: [{ text: string }] } | undefined {
  const text = buildSystemInstructionText(options);
  if (!text) return undefined;
  return { parts: [{ text }] };
}
