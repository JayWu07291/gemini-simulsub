import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("Clean-Room architecture boundaries", () => {
  it("keeps src/core/ 100% free of chrome.*, DOM globals, and node:* imports", () => {
    const coreDir = path.resolve("src/core");
    const files = readdirSync(coreDir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(6);

    for (const file of files) {
      const content = stripComments(readFileSync(path.join(coreDir, file), "utf8"));
      expect(content, `${file} must not reference chrome.*`).not.toMatch(/\bchrome\./);
      expect(content, `${file} must not reference document.*`).not.toMatch(/\bdocument\./);
      expect(content, `${file} must not reference window.*`).not.toMatch(/\bwindow\./);
      expect(content, `${file} must not import node:*`).not.toMatch(/from\s+["']node:/);
    }
  });

  it("never stores apiKey in chrome.storage.sync or localStorage", () => {
    const extDir = path.resolve("src/extension");
    const files = readdirSync(extDir).filter((f) => f.endsWith(".ts"));
    for (const file of files) {
      const content = stripComments(readFileSync(path.join(extDir, file), "utf8"));
      expect(content, `${file} must not use chrome.storage.sync`).not.toMatch(/chrome\.storage\.sync/);
      expect(content, `${file} must not use localStorage`).not.toMatch(/\blocalStorage\b/);
    }
  });
});
