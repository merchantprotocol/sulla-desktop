#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export class SupportStandaloneImportChecker {
  static DEFAULT_ENTRYPOINTS = Object.freeze([
    'window/supportCenter.ts',
    'main/supportRemote.ts',
    'main/supportTimeline.ts',
    'main/support/supportCloud.ts',
    'main/support/supportIdentity.ts',
  ]);

  static DEFAULT_FORBIDDEN = Object.freeze([
    /main\/cloud\/cloudFetch/,
    /main\/sullaCloudAuth/,
    /vault-broker/i,
    /(?:^|\/)agent\//,
    /agent\/database/,
    /ServiceLifecycleManager/,
  ]);

  // Boundaries: modules support may call but whose own graph is not walked.
  // config/settingsImpl: getSettings() returns in-memory settings; its agent import is a
  // lazy, failure-tolerant import used only when a setting is saved, never on a support path.
  static DEFAULT_BOUNDARY = Object.freeze(['config/settingsImpl.ts']);

  // Pure data with no imports: the default heartbeat prompt string referenced by config/settings.
  static DEFAULT_ALLOWED = Object.freeze(['agent/prompts/heartbeat']);

  static #REGEX_START_CHARS = '([{,;:?!=&|^~+-*%}';

  static #REGEX_START_KEYWORDS = Object.freeze([
    'return', 'throw', 'case', 'in', 'of', 'typeof', 'void',
    'delete', 'await', 'yield', 'new', 'else', 'do', 'default',
  ]);

  static #SPECIFIER_PATTERNS = SupportStandaloneImportChecker.#buildSpecifierPatterns();

  static #buildSpecifierPatterns() {
    const ident = '[A-Za-z_$][\\w$]*';
    const str = '[\'"]\\0(\\d+)\\0[\'"]';
    const strNonCapturing = '[\'"]\\0\\d+\\0[\'"]';
    const strOrTpl = '[\'"`]\\0(\\d+)\\0[\'"`]';
    const identOrStr = `(?:${ident}|${strNonCapturing})`;
    const namedItem = `(?:type\\s+)?${identOrStr}(?:\\s+as\\s+${identOrStr})?`;
    const namedList = `\\{\\s*(?:${namedItem}(?:\\s*,\\s*${namedItem})*\\s*,?\\s*)?\\}`;
    const importNamespace = `\\*\\s+as\\s+${ident}`;
    const exportNamespace = `\\*(?:\\s+as\\s+(?:${ident}\\s+|${strNonCapturing}\\s*)|\\s*)`;

    return Object.freeze([
      // 1a. Static import ... from 'spec' (skips type-only `import type ...`)
      new RegExp(
        `(?:^|[;}\\n])[ \\t\\r]*import(?:` +
          `\\s*${namedList}\\s*` +
          `|\\s*${importNamespace}\\s+` +
          `|\\s+(?!type\\s+(?!from\\b)(?:\\*|\\{|[A-Za-z_$]))${ident}(?:\\s*,\\s*(?:${importNamespace}\\s+|${namedList}\\s*)|\\s+)` +
        `)from\\s*${str}`,
        'g',
      ),
      // 1b. Static export ... from 'spec' (skips `export type ...` and never crosses class/function declarations)
      new RegExp(
        `(?:^|[;}\\n])[ \\t\\r]*export(?:` +
          `\\s*${namedList}\\s*` +
          `|\\s*${exportNamespace}` +
        `)from\\s*${str}`,
        'g',
      ),
      // 2. Side-effect import 'spec'
      new RegExp(`(?:^|[;}\\n])[ \\t\\r]*import\\s*${str}`, 'g'),
      // 3. Dynamic import('spec')
      new RegExp(`(?<!\\.\\s*)(?<![$\\w])import\\s*\\(\\s*${strOrTpl}\\s*(?:,|\\))`, 'g'),
      // 4. CommonJS require('spec')
      new RegExp(`(?<!\\.\\s*)(?<![$\\w])require\\s*\\(\\s*${strOrTpl}\\s*\\)`, 'g'),
    ]);
  }

  constructor(options = {}) {
    this.root = path.resolve(options.root ?? 'pkg/sulla-desktop');
    this.entrypoints = [...(options.entrypoints ?? SupportStandaloneImportChecker.DEFAULT_ENTRYPOINTS)];
    this.forbidden = [...(options.forbidden ?? SupportStandaloneImportChecker.DEFAULT_FORBIDDEN)];
    this.boundary = new Set(options.boundary ?? SupportStandaloneImportChecker.DEFAULT_BOUNDARY);
    this.allowed = new Set(options.allowed ?? SupportStandaloneImportChecker.DEFAULT_ALLOWED);
  }

  /**
   * Strips line/block comments while preserving string and template literals, then extracts
   * runtime module specifiers from static imports/re-exports, side-effect imports, dynamic
   * import(), and CommonJS require() calls.
   */
  extractSpecifiers(source) {
    const { code, strings } = this.#scanCode(source);
    const matches = [];

    for (const pattern of SupportStandaloneImportChecker.#SPECIFIER_PATTERNS) {
      for (const match of code.matchAll(pattern)) {
        matches.push({ index: match.index, spec: strings[Number(match[1])] });
      }
    }

    matches.sort((a, b) => a.index - b.index);
    return matches.map((entry) => entry.spec);
  }

  /**
   * Walks the transitive runtime dependency graph from `entrypoints` and returns all policy
   * violations found outside `boundary` and `allowed`.
   */
  check() {
    const queue = [...this.entrypoints];
    const seen = new Set();
    const violations = [];

    while (queue.length) {
      const rel = queue.shift();
      if (seen.has(rel)) continue;
      seen.add(rel);
      if (this.boundary.has(rel)) continue;

      const file = path.join(this.root, rel);
      const source = fs.readFileSync(file, 'utf8');

      for (const spec of this.extractSpecifiers(source)) {
        const target = this.#resolveTarget(rel, spec);
        if (target === null) continue;

        if (!this.allowed.has(target) && this.forbidden.some((rule) => rule.test(spec) || rule.test(target))) {
          violations.push(`${rel}: ${spec}`);
        }

        const resolved = this.#resolveFile(target);
        if (resolved !== null) queue.push(resolved);
      }
    }

    return {
      passed: violations.length === 0,
      seenCount: seen.size,
      seen: [...seen],
      violations,
    };
  }

  #resolveTarget(rel, spec) {
    if (spec.startsWith('@pkg/')) return spec.slice(5);
    if (spec.startsWith('.')) {
      return path.normalize(path.join(path.dirname(rel), spec)).replace(/\\/g, '/');
    }
    return null;
  }

  #resolveFile(target) {
    const candidates = [
      target,
      `${target}.ts`,
      `${target}.tsx`,
      `${target}.js`,
      `${target}.mjs`,
      `${target}.vue`,
      path.join(target, 'index.ts').replace(/\\/g, '/'),
      path.join(target, 'index.js').replace(/\\/g, '/'),
    ];
    for (const candidate of candidates) {
      const fullPath = path.join(this.root, candidate);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        return candidate;
      }
    }
    return null;
  }

  #canStartRegex(code) {
    let idx = code.length - 1;
    while (idx >= 0 && (code[idx] === ' ' || code[idx] === '\t' || code[idx] === '\r' || code[idx] === '\n')) {
      idx--;
    }
    if (idx < 0) return true;
    const ch = code[idx];
    if (SupportStandaloneImportChecker.#REGEX_START_CHARS.includes(ch)) return true;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let start = idx;
      while (start > 0 && /[A-Za-z0-9_$]/.test(code[start - 1])) start--;
      const word = code.slice(start, idx + 1);
      return SupportStandaloneImportChecker.#REGEX_START_KEYWORDS.includes(word);
    }
    return false;
  }

  #tryScanRegexLiteral(source, start) {
    const n = source.length;
    let inClass = false;
    let j = start + 1;

    while (j < n) {
      const ch = source[j];
      if (ch === '\n' || ch === '\r') return -1;
      if (ch === '\\') {
        if (j + 1 >= n || source[j + 1] === '\n' || source[j + 1] === '\r') return -1;
        j += 2;
        continue;
      }
      if (ch === '[') {
        inClass = true;
        j++;
        continue;
      }
      if (ch === ']' && inClass) {
        inClass = false;
        j++;
        continue;
      }
      if (ch === '/' && !inClass) {
        j++;
        while (j < n && /[a-zA-Z]/.test(source[j])) j++;
        return j;
      }
      j++;
    }
    return -1;
  }

  #scanTemplateChunk(source, start, strings, templateBraceDepths, isOpening) {
    const n = source.length;
    let i = start;
    let chunkOut = isOpening ? '`' : '';
    let raw = '';
    let hasNewline = false;

    while (i < n) {
      const ch = source[i];
      if (ch === '\\') {
        const next = source[i + 1] ?? '';
        if (next === '\n') {
          chunkOut += '\n';
          hasNewline = true;
        }
        raw += ch + next;
        i += next ? 2 : 1;
        continue;
      }
      if (ch === '`') {
        if (isOpening && !hasNewline) {
          const idx = strings.length;
          strings.push(raw);
          return { nextIndex: i + 1, emitted: `\`\0${idx}\0\`` };
        }
        return { nextIndex: i + 1, emitted: `${chunkOut}\`` };
      }
      if (ch === '$' && source[i + 1] === '{') {
        templateBraceDepths.push(0);
        return { nextIndex: i + 2, emitted: `${chunkOut}\${` };
      }
      if (ch === '\n') {
        chunkOut += '\n';
        hasNewline = true;
      }
      raw += ch;
      i++;
    }

    return { nextIndex: n, emitted: chunkOut };
  }

  #scanCode(source) {
    const strings = [];
    const templateBraceDepths = [];
    const n = source.length;
    let code = '';
    let i = 0;

    if (source.startsWith('#!')) {
      while (i < n && source[i] !== '\n') i++;
    }

    while (i < n) {
      const c = source[i];
      const d = source[i + 1];

      if (c === '/' && d === '/') {
        while (i < n && source[i] !== '\n') i++;
        continue;
      }

      if (c === '/' && d === '*') {
        code += ' ';
        i += 2;
        while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
          if (source[i] === '\n') code += '\n';
          i++;
        }
        i += 2;
        continue;
      }

      if (c === '"' || c === "'") {
        const quote = c;
        let text = '';
        i++;
        while (i < n && source[i] !== quote) {
          if (source[i] === '\\') {
            const next = source[i + 1] ?? '';
            if (next === '\r' && source[i + 2] === '\n') {
              code += '\n';
              text += '\\\r\n';
              i += 3;
              continue;
            }
            if (next === '\n') code += '\n';
            text += source[i] + next;
            i += next ? 2 : 1;
            continue;
          }
          if (source[i] === '\n' || source[i] === '\r') break;
          text += source[i];
          i++;
        }
        if (source[i] === quote) {
          const idx = strings.length;
          strings.push(text);
          code += `${quote}\0${idx}\0${quote}`;
          i++;
        }
        continue;
      }

      if (c === '`') {
        const scanned = this.#scanTemplateChunk(source, i + 1, strings, templateBraceDepths, true);
        code += scanned.emitted;
        i = scanned.nextIndex;
        continue;
      }

      if (c === '/' && this.#canStartRegex(code)) {
        const end = this.#tryScanRegexLiteral(source, i);
        if (end !== -1) {
          code += '/ /';
          i = end;
          continue;
        }
      }

      if (templateBraceDepths.length > 0) {
        if (c === '{') {
          templateBraceDepths[templateBraceDepths.length - 1]++;
          code += c;
          i++;
          continue;
        }
        if (c === '}') {
          if (templateBraceDepths[templateBraceDepths.length - 1] > 0) {
            templateBraceDepths[templateBraceDepths.length - 1]--;
            code += c;
            i++;
            continue;
          }
          templateBraceDepths.pop();
          code += '}';
          const scanned = this.#scanTemplateChunk(source, i + 1, strings, templateBraceDepths, false);
          code += scanned.emitted;
          i = scanned.nextIndex;
          continue;
        }
      }

      code += c;
      i++;
    }

    return { code, strings };
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = new SupportStandaloneImportChecker().check();
  if (!result.passed) {
    console.error(`Support standalone import policy failed:\n${result.violations.join('\n')}`);
    process.exit(1);
  }
  console.log(`Support standalone import policy passed (${result.seenCount} modules).`);
}
