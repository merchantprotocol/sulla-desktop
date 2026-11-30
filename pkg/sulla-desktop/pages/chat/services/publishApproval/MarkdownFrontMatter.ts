// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface MarkdownFrontMatterSplit {
  fields: { key: string; value: string }[];
  body: string;
}

/** Splits a leading `---` YAML block into key/value rows so the viewer can show it as a compact table. */
export class MarkdownFrontMatter {
  split(markdown: string): MarkdownFrontMatterSplit {
    const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown);
    if (!match) return { fields: [], body: markdown };
    const fields: { key: string; value: string }[] = [];
    for (const line of match[1].split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon <= 0 || /^\s/.test(line)) return { fields: [], body: markdown };
      fields.push({ key: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() });
    }
    return { fields, body: markdown.slice(match[0].length) };
  }
}
