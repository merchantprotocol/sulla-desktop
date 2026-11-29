// SPDX-License-Identifier: GPL-2.0-or-later
//
// Turns architecture-guard problems into GitHub Actions workflow commands so
// a failing guard names each offending file in the run's annotations (agents
// read CI through check-run annotations; raw job logs are not available to
// them).
//
// GitHub keeps only the first 10 error, 10 warning and 10 notice annotations
// per step. Problems therefore go out one per annotation as ::error, then
// ::warning, then ::notice (each still says it is a guard failure), and any
// that remain after that are listed in one final ::error, split into
// <= MAX_MESSAGE-character parts so nothing is cut at GitHub's 4096-char
// message limit. The plain-text report guard.mjs prints is unchanged.

export class GuardProblem {
  constructor(file, rule, message) {
    this.file = file;
    this.rule = rule;
    this.message = message;
  }

  /** Parses guard.mjs problem text: `<file>: [<rule>] <message>` or `<file>: <message>`. */
  static parse(text, fallbackRule) {
    const ruled = String(text).match(/^(.+?): \[([\w-]+)\] ([\s\S]*)$/);
    if (ruled) return new GuardProblem(ruled[1], ruled[2], ruled[3]);
    const plain = String(text).match(/^([^\s:][^:]*?): ([\s\S]*)$/);
    if (plain) return new GuardProblem(plain[1], fallbackRule, plain[2]);
    return new GuardProblem('', fallbackRule, String(text));
  }

  /** A fixed allowlist entry (`<file>: [<rule>] <detail>`): fails the guard until pruned. */
  static stale(text, hint) {
    const parsed = GuardProblem.parse(text, 'allowlist');
    return new GuardProblem(parsed.file, 'stale-allowlist', `[${parsed.rule}] ${parsed.message}. ${hint}`);
  }
}

export class GuardAnnotations {
  static PER_LEVEL = 10;
  static MAX_MESSAGE = 3900;

  constructor({ enabled, writer = (line) => process.stdout.write(line) }) {
    this.enabled = enabled;
    this.writer = writer;
  }

  /** @param {GuardProblem[]} problems in report order */
  emit(problems) {
    if (!this.enabled || problems.length === 0) return;
    const levels = ['error', 'warning', 'notice'];
    const perLevel = GuardAnnotations.PER_LEVEL;
    const individual = levels.length * perLevel;
    // Keep the last error slot for the overflow list when the problems will not all fit one per annotation.
    const overflow = problems.length > individual;
    const singles = overflow ? individual - 1 : problems.length;
    for (let i = 0; i < singles; i++) {
      const slot = overflow && i >= perLevel - 1 ? i + 1 : i; // skip error slot 10, it holds the list
      this.writer(`${this.commandFor(levels[Math.floor(slot / perLevel)], problems[i], problems.length)}\n`);
    }
    if (overflow) this.writer(`${this.overflowCommand(problems.slice(singles), problems.length)}\n`);
  }

  commandFor(level, problem, total) {
    const title = `architecture-guard ${problem.rule}${level === 'error' ? '' : ` (guard failure; ${total} problem(s))`}`;
    const file = problem.file ? `file=${this.escapeProperty(problem.file)},` : '';
    return `::${level} ${file}title=${this.escapeProperty(title)}::${this.escapeData(this.clip(`${problem.rule} ${problem.message}`))}`;
  }

  overflowCommand(rest, total) {
    const header = `${rest.length} more of ${total} problem(s):\n`;
    let body = '';
    let shown = 0;
    for (const problem of rest) {
      const line = `${problem.file || '(repo)'}: ${problem.rule}\n`;
      if (header.length + body.length + line.length > GuardAnnotations.MAX_MESSAGE - 60) break;
      body += line;
      shown++;
    }
    if (shown < rest.length) body += `... and ${rest.length - shown} more (run node scripts/architecture-guard/guard.mjs locally)\n`;
    return `::error title=${this.escapeProperty('architecture-guard remaining problems')}::${this.escapeData(`${header}${body}`.trimEnd())}`;
  }

  clip(text) {
    const max = GuardAnnotations.MAX_MESSAGE;
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
  }

  escapeData(value) {
    return String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  }

  escapeProperty(value) {
    return this.escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
  }
}
