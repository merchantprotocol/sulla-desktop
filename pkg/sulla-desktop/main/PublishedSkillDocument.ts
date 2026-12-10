// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SkillFile } from '@pkg/agent/database/models/SkillDefinitionModel';
import type { ParsedSkill } from '@pkg/agent/services/SkillDefinitionService';
import Logging from '@pkg/utils/logging';

interface PublishedSkillDocumentLogger {
  warn(...args: unknown[]): void;
}

type SkillMarkdownParser = (raw: string, fallbackSlug: string, files: Record<string, SkillFile>) => ParsedSkill | null;
type SkillMarkdownSplitter = (raw: string) => { frontmatterText: string; body: string } | null;
type SkillFileReader = (file: SkillFile) => string;

/** Reads the published root skill document, tolerating the legacy no-frontmatter and filename forms. */
export class PublishedSkillDocument {
  constructor(
    private readonly parseMarkdown: SkillMarkdownParser,
    private readonly splitMarkdown: SkillMarkdownSplitter,
    private readonly readFile: SkillFileReader,
    private readonly logger: PublishedSkillDocumentLogger = Logging.background,
  ) {}

  rootFileName(files: Record<string, SkillFile>): string | undefined {
    const names = Object.keys(files);
    return names.find(name => name === 'SKILL.md') ?? names.find(name => name.toLowerCase() === 'skill.md');
  }

  findAnchor<T extends { path: string }>(rows: readonly T[], folderPath: string): T | undefined {
    const prefix = `${ folderPath }/`;
    const exactPath = `${ prefix }SKILL.md`;
    return rows.find(row => row.path === exactPath)
      ?? rows.find(row => row.path.startsWith(prefix) && row.path.slice(prefix.length).toLowerCase() === 'skill.md');
  }

  parse(files: Record<string, SkillFile>, slug: string): ParsedSkill | null {
    const rootVariants = Object.keys(files).filter(name => name.toLowerCase() === 'skill.md');
    if (rootVariants.length > 1) {
      this.logger.warn('[PublishedSkillDocument] Multiple root SKILL.md filename variants found; using one canonical root document:', rootVariants);
    }
    const rootFileName = this.rootFileName(files);
    if (!rootFileName) return null;

    const raw = this.readFile(files[rootFileName]);
    const otherFiles = Object.fromEntries(Object.entries(files).filter(([name]) => name.toLowerCase() !== 'skill.md'));
    const markdown = this.splitMarkdown(raw) ? raw : this.withGeneratedFrontmatter(raw, slug);
    return this.parseMarkdown(markdown, slug, otherFiles);
  }

  private withGeneratedFrontmatter(raw: string, slug: string): string {
    const title = this.headingTitle(raw) ?? slug;
    return `---\nslug: ${ JSON.stringify(slug) }\ntitle: ${ JSON.stringify(title) }\ndescription: ""\n---\n${ raw }`;
  }

  private headingTitle(raw: string): string | null {
    for (const line of raw.split(/\r?\n/)) {
      const title = /^# ([^\r\n]+)$/.exec(line)?.[1]?.trim();
      if (title) return title;
    }
    return null;
  }
}
