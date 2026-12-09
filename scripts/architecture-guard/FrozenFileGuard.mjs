// SPDX-License-Identifier: GPL-2.0-or-later
//
// Frozen files (architecture-guard rule `frozen`). A frozen file is legacy code that stays in
// service until its replacement lands and takes bug fixes only. Its entry in
// architecture-guard.config.json under "frozen" pins:
//   exports     the exported names; additions require an exception
//   exceptions  one dated, approved entry per export addition (see ARCHITECTURE-GUARD.md)
//
// Against the PR base (GUARD_BASE_REF) it also fails when a PR adds an export without an exception,
// or drops a frozen entry while the file still exists.

const DECLARED_EXPORT = /^export\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:class|function\s*\*?|const|let|var|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/gm;
const EXPORT_LIST = /^export\s+(?:type\s+)?\{([^}]*)\}/gm;
const EXPORT_STAR = /^export\s+(?:type\s+)?\*(?:\s+as\s+([A-Za-z_$][\w$]*))?/gm;
const ANONYMOUS_DEFAULT = /^export\s+default\s+(?!(?:abstract\s+)?(?:async\s+)?(?:class|function)\s+[A-Za-z_$])/gm;

export class FrozenFileGuard {
  /**
   * @param {{ exists(file: string): boolean, read(file: string): string, code(src: string): string }} source
   *   `code` returns the source with comments and string contents blanked (guard.mjs's stripper).
   */
  constructor(source) {
    this.source = source;
  }

  /** Names a module exports, from comment/string-stripped code. `*` marks an unnamed `export *`. */
  exportedNames(code) {
    const names = new Set();
    for (const m of code.matchAll(DECLARED_EXPORT)) names.add(m[1]);
    for (const m of code.matchAll(EXPORT_LIST)) {
      for (const part of m[1].split(',')) {
        const spec = part.trim().replace(/^type\s+/, '');
        if (!spec) continue;
        const alias = spec.split(/\s+as\s+/);
        names.add(alias[alias.length - 1].trim());
      }
    }
    for (const m of code.matchAll(EXPORT_STAR)) names.add(m[1] || '*');
    if (ANONYMOUS_DEFAULT.test(code)) names.add('default');
    ANONYMOUS_DEFAULT.lastIndex = 0;
    return [...names].sort();
  }

  /**
   * @param {Record<string, FrozenEntry>} frozen      this branch's entries
   * @param {Record<string, FrozenEntry> | null} base the PR base's entries (null: no base to compare)
   * @returns {{ errors: string[], warnings: string[] }}
   */
  check(frozen, base = null) {
    const errors = [];
    const warnings = [];
    for (const [file, entry] of Object.entries(frozen || {})) {
      errors.push(...this.entryProblems(file, entry));
      if (!this.source.exists(file)) {
        errors.push(`${file}: [frozen] file is gone. Remove its "frozen" entry from architecture-guard.config.json in the same PR.`);
        continue;
      }
      const src = this.source.read(file);
      const allowed = new Set(entry.exports);
      const names = this.exportedNames(this.source.code(src));
      const added = names.filter(name => !allowed.has(name));
      if (added.length) {
        errors.push(`${file}: [frozen] new export(s) ${added.join(', ')}. Frozen files may not gain exports; export from the replacement instead, or record an exception (ARCHITECTURE-GUARD.md).`);
      }
      const dropped = entry.exports.filter(name => !names.includes(name));
      if (dropped.length) warnings.push(`${file}: [frozen] no longer exports ${dropped.join(', ')}; you may drop them from its exports list.`);
    }
    if (base) errors.push(...this.baseProblems(frozen || {}, base));
    return { errors, warnings };
  }

  entryProblems(file, entry) {
    const problems = [];
    if (!Array.isArray(entry?.exports)) problems.push(`${file}: [frozen] exports must be a list of names.`);
    if (typeof entry?.reason !== 'string' || !entry.reason.trim()) problems.push(`${file}: [frozen] reason is required.`);
    for (const [i, ex] of (entry?.exceptions || []).entries()) {
      for (const key of ['date', 'reason', 'approvedBy']) {
        if (typeof ex?.[key] !== 'string' || !ex[key].trim()) problems.push(`${file}: [frozen] exceptions[${i}].${key} is required.`);
      }
    }
    return problems;
  }

  baseProblems(frozen, base) {
    const problems = [];
    for (const [file, was] of Object.entries(base)) {
      const now = frozen[file];
      if (!now) {
        if (this.source.exists(file)) problems.push(`${file}: [frozen] the PR unfreezes a file that still exists. Delete the file (its replacement has landed) or keep it frozen.`);
        continue;
      }
      const newExports = (now.exports || []).filter(name => !(was.exports || []).includes(name));
      if (!newExports.length) continue;
      const before = (was.exceptions || []).length;
      const after = (now.exceptions || []).length;
      if (after <= before) {
        problems.push(`${file}: [frozen] exports expanded (exports + ${newExports.join(', ')}) without a new exceptions entry. Add one (date, reason, approvedBy).`);
      }
    }
    return problems;
  }
}

/** @typedef {{ reason: string, exports: string[], until?: string, exceptions?: Array<{ date: string, reason: string, approvedBy: string, pr?: string }> }} FrozenEntry */
