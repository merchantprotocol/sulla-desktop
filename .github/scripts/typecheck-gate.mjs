#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Runs `yarn tsc` for one project graph and fails the step only on
// TypeScript diagnostics that are not already recorded in that graph's
// baseline file. This lets CI gate new regressions in a graph that still
// carries pre-existing errors on main, without silently skipping the
// check altogether.
//
// A diagnostic's fingerprint is `file\tTScode\tnormalized message` —
// deliberately WITHOUT line/column. Line numbers shift whenever an
// unrelated edit adds or removes a line above an existing error, which
// would make a line-keyed baseline flag unchanged errors as "new". The
// baseline instead stores, per fingerprint, how many instances of that
// exact (file, code, message) tsc reported. If a graph gains another
// occurrence of an already-baselined error in the same file (e.g. a
// second `Cannot find module 'x'` in a file that already had one), the
// count for that fingerprint goes up and the extra instance(s) fail the
// gate, even though no new fingerprint was introduced. Fixing a
// pre-existing error only ever lowers a count, which never fails the
// gate — a stale baseline entry just gets logged as a reminder to
// regenerate.
//
// Regenerate a baseline after intentionally accepting new pre-existing
// errors (e.g. widening a graph's include set):
//   node .github/scripts/typecheck-gate.mjs --project <tsconfig> \
//     --baseline <baseline-file> --write-baseline [-- <extra tsc args>]
// then commit the rewritten baseline file. In CI, run the `typecheck`
// job via `workflow_dispatch` with `write_baseline: true` on the branch
// whose baselines you want to refresh: it regenerates all three graphs'
// baselines from that ref's actual tsc output and commits them back to
// the same branch automatically (see .github/workflows/agent-tests.yml).

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export class TypeScriptDiagnostic {
  constructor(file, line, code, message) {
    this.file = file;
    this.line = line;
    this.code = code;
    this.message = message;
  }

  get fingerprint() {
    return `${this.file}\t${this.code}\t${this.message}`;
  }

  static normalizeMessage(message) {
    return message.trim().replace(/\s+/g, ' ');
  }

  static parse(rawLine) {
    const match = rawLine.match(/^(.+?)\((\d+),\d+\): error (TS\d+): (.+)$/);
    if (!match) return null;
    const [, file, line, code, message] = match;
    return new TypeScriptDiagnostic(file, Number(line), code, TypeScriptDiagnostic.normalizeMessage(message));
  }
}

/**
 * Files the change under test touches (one repo-relative path per line, written by the
 * workflow from `git diff --name-only <base> HEAD`). New errors in these files are the
 * ones the author most likely caused, so they are named first.
 */
export class ChangedFiles {
  constructor(paths = []) {
    this.paths = new Set(paths);
  }

  static readFrom(path) {
    if (!path || !existsSync(path)) return new ChangedFiles();
    return new ChangedFiles(readFileSync(path, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean));
  }

  has(file) {
    return this.paths.has(file);
  }
}

/**
 * GitHub keeps only the first 10 error, 10 warning and 10 notice annotations per step
 * (and about 50 per job, across the three graph steps), so each graph step spends at most
 * `total` annotations and never more than 10 of one level.
 */
export class AnnotationBudget {
  static PER_LEVEL = 10;

  constructor(total) {
    this.remaining = total;
    this.used = { error: 0, warning: 0, notice: 0 };
  }

  /** Reserves the most severe level still free, or null when the step's budget is spent. */
  take() {
    if (this.remaining <= 0) return null;
    for (const level of ['error', 'warning', 'notice']) {
      if (this.used[level] < AnnotationBudget.PER_LEVEL) {
        this.used[level]++;
        this.remaining--;
        return level;
      }
    }
    return null;
  }
}

/**
 * Packs a graph's new errors into a few list annotations, grouped by file, with errors in
 * changed files first. GitHub cuts an annotation message at 4096 characters, so each part
 * stays under MAX_MESSAGE; when the list will not fit the parts it may use, messages are
 * shortened (down to just `L<line> <code>`) until every new error is named.
 */
export class NewErrorDigest {
  static MAX_MESSAGE = 3900;
  static HEADER_RESERVE = 300;
  static MESSAGE_LENGTHS = [200, 120, 60, 0];

  constructor(project, diagnostics, changedFiles = new ChangedFiles()) {
    this.project = project;
    this.changedFiles = changedFiles;
    const changed = diagnostics.filter((d) => changedFiles.has(d.file));
    this.changedCount = changed.length;
    this.ordered = [...changed, ...diagnostics.filter((d) => !changedFiles.has(d.file))];
  }

  /** @returns {{ parts: string[], messageLength: number, unlisted: number }} */
  parts(maxParts) {
    let packed;
    for (const messageLength of NewErrorDigest.MESSAGE_LENGTHS) {
      packed = this.pack(messageLength);
      if (packed.length <= maxParts) return { parts: this.withHeaders(packed, messageLength, 0), messageLength, unlisted: 0 };
    }
    const kept = packed.slice(0, maxParts);
    const unlisted = this.ordered.length - kept.reduce((sum, part) => sum + part.count, 0);
    kept[kept.length - 1].text += `\n... and ${unlisted} more new error(s) not listed here: see the step summary`;
    return { parts: this.withHeaders(kept, 0, unlisted), messageLength: 0, unlisted };
  }

  groups() {
    const groups = new Map();
    for (const diagnostic of this.ordered) {
      if (!groups.has(diagnostic.file)) groups.set(diagnostic.file, []);
      groups.get(diagnostic.file).push(diagnostic);
    }
    return groups;
  }

  pack(messageLength) {
    const limit = NewErrorDigest.MAX_MESSAGE - NewErrorDigest.HEADER_RESERVE;
    const parts = [];
    let current = { text: '', count: 0 };
    const flush = () => {
      if (current.count) parts.push(current);
      current = { text: '', count: 0 };
    };
    for (const [file, diagnostics] of this.groups()) {
      const label = `${file}${this.changedFiles.has(file) ? ' (changed in this diff)' : ''}`;
      const entries = diagnostics.map((d) => this.entryFor(d, messageLength));
      const separator = messageLength === 0 ? ', ' : '\n  ';
      let block = `${label}:${messageLength === 0 ? ' ' : '\n  '}`;
      let blockCount = 0;
      for (const entry of entries) {
        const piece = `${blockCount ? separator : ''}${entry}`;
        if (current.text.length + block.length + piece.length + 1 > limit && (current.count || blockCount)) {
          if (blockCount) {
            current.text += `${current.text ? '\n' : ''}${block}`;
            current.count += blockCount;
          }
          flush();
          if (blockCount) block = `${label} (cont.):${messageLength === 0 ? ' ' : '\n  '}`;
          blockCount = 0;
        }
        block += `${blockCount ? separator : ''}${entry}`;
        blockCount++;
      }
      current.text += `${current.text ? '\n' : ''}${block}`;
      current.count += blockCount;
    }
    flush();
    return parts;
  }

  entryFor(diagnostic, messageLength) {
    const head = `L${diagnostic.line} ${diagnostic.code}`;
    if (messageLength === 0) return head;
    const message = diagnostic.message.length > messageLength ? `${diagnostic.message.slice(0, messageLength - 1)}…` : diagnostic.message;
    return `${head} ${message}`;
  }

  withHeaders(parts, messageLength, unlisted) {
    const total = this.ordered.length;
    return parts.map((part, index) => {
      const lead = index === 0
        ? `${total} new error(s) not in the baseline; ${this.changedCount} in files this diff changes (listed first)${messageLength ? '' : '; messages omitted to fit'}${unlisted ? `; ${unlisted} not listed` : ''}.\n`
        : '';
      return `${lead}${part.text}`;
    });
  }
}

export class GitHubAnnotationReporter {
  // 14 per graph step: three graph steps plus the job's own annotations stay under ~50 per job.
  static STEP_BUDGET = 14;

  constructor({ githubActions, summaryPath, changedFiles = new ChangedFiles(), stepBudget = GitHubAnnotationReporter.STEP_BUDGET, commandWriter = (value) => process.stdout.write(value), summaryAppender = appendFileSync }) {
    this.githubActions = githubActions;
    this.summaryPath = summaryPath;
    this.changedFiles = changedFiles;
    this.stepBudget = stepBudget;
    this.commandWriter = commandWriter;
    this.summaryAppender = summaryAppender;
  }

  beforeTypecheck() {
    if (this.githubActions) this.commandWriter('::remove-matcher owner=tsc::\n');
  }

  report(project, diagnostics, staleFingerprints) {
    const digest = new NewErrorDigest(project, diagnostics, this.changedFiles);
    if (this.githubActions && diagnostics.length > 0) {
      for (const command of this.commandsFor(digest)) this.commandWriter(`${command}\n`);
    }
    if (this.summaryPath) this.summaryAppender(this.summaryPath, this.summaryFor(project, digest.ordered, staleFingerprints));
  }

  /**
   * Errors in changed files get the first (error-level) file:line annotations, then list
   * parts name every new error, then whatever budget is left marks the next errors by
   * file:line so the diff view shows them too.
   */
  commandsFor(digest) {
    const budget = new AnnotationBudget(this.stepBudget);
    const reservedForLines = Math.min(3, digest.ordered.length);
    const changedFirst = digest.ordered.slice(0, Math.min(reservedForLines, digest.changedCount));
    const commands = changedFirst.map((diagnostic) => this.annotationFor(diagnostic, budget.take()));
    const { parts } = digest.parts(Math.max(1, this.stepBudget - reservedForLines));
    parts.forEach((text, index) => {
      const title = `typecheck-gate ${digest.project}: ${digest.ordered.length} new error(s), part ${index + 1}/${parts.length}`;
      commands.push(`::${budget.take()} title=${this.escapeProperty(title)}::${this.escapeData(text)}`);
    });
    for (const diagnostic of digest.ordered.slice(changedFirst.length)) {
      const level = budget.take();
      if (!level) break;
      commands.push(this.annotationFor(diagnostic, level));
    }
    return commands;
  }

  annotationFor(diagnostic, level = 'error') {
    const title = `typecheck-gate new error ${diagnostic.code}`;
    return `::${level} file=${this.escapeProperty(diagnostic.file)},line=${diagnostic.line},title=${this.escapeProperty(title)}::${this.escapeData(diagnostic.message)}`;
  }

  summaryFor(project, diagnostics, staleFingerprints) {
    const lines = [
      `## Typecheck gate: \`${project}\``,
      '',
      `**New TypeScript errors: ${diagnostics.length}**`,
    ];
    if (diagnostics.length === 0) lines.push('', '- None');
    else lines.push('', ...diagnostics.map((diagnostic) => `- \`${diagnostic.file}:${diagnostic.line} ${diagnostic.code}\` ${diagnostic.message}`));
    lines.push('', `**Stale baseline fingerprints: ${staleFingerprints.length}**`);
    if (staleFingerprints.length === 0) lines.push('', '- None');
    else lines.push('', ...staleFingerprints.map((fingerprint) => `- \`${fingerprint}\``));
    return `${lines.join('\n')}\n\n`;
  }

  escapeData(value) {
    return String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  }

  escapeProperty(value) {
    return this.escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
  }
}

class DiagnosticBaseline {
  constructor(counts) {
    this.counts = counts; // Map<fingerprint, number>
  }

  static empty() {
    return new DiagnosticBaseline(new Map());
  }

  static readFrom(path) {
    if (!existsSync(path)) return DiagnosticBaseline.empty();
    const counts = new Map();
    for (const rawLine of readFileSync(path, 'utf8').split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const tabIndex = line.indexOf('\t');
      const count = Number(line.slice(0, tabIndex));
      const fingerprint = line.slice(tabIndex + 1);
      counts.set(fingerprint, count);
    }
    return new DiagnosticBaseline(counts);
  }

  countFor(fingerprint) {
    return this.counts.get(fingerprint) ?? 0;
  }

  staleFingerprints(currentCounts) {
    return [...this.counts.keys()].filter((fingerprint) => !currentCounts.has(fingerprint));
  }

  static serialize(currentCounts) {
    const lines = [...currentCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([fingerprint, count]) => `${count}\t${fingerprint}`);
    return lines.length ? `${lines.join('\n')}\n` : '';
  }
}

class TypecheckBaselineGate {
  constructor({ project, baselinePath, extraArgs, writeBaseline, reporter }) {
    this.project = project;
    this.baselinePath = baselinePath;
    this.extraArgs = extraArgs;
    this.writeBaseline = writeBaseline;
    this.reporter = reporter;
  }

  runTsc() {
    const args = ['tsc', '--project', this.project, ...this.extraArgs];
    return spawnSync('yarn', args, {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 64,
    });
  }

  run() {
    this.reporter.beforeTypecheck();
    const result = this.runTsc();
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    process.stdout.write(output);

    const diagnostics = output
      .split('\n')
      .map((line) => TypeScriptDiagnostic.parse(line))
      .filter(Boolean);

    const currentCounts = new Map();
    const instancesByFingerprint = new Map();
    for (const diagnostic of diagnostics) {
      currentCounts.set(diagnostic.fingerprint, (currentCounts.get(diagnostic.fingerprint) ?? 0) + 1);
      if (!instancesByFingerprint.has(diagnostic.fingerprint)) instancesByFingerprint.set(diagnostic.fingerprint, []);
      instancesByFingerprint.get(diagnostic.fingerprint).push(diagnostic);
    }

    if (this.writeBaseline) {
      if (result.status !== 0 && diagnostics.length === 0) {
        console.error(
          `typecheck-gate: yarn tsc --project ${this.project} exited ${result.status} with no parsed diagnostics — refusing to write an empty baseline.`,
        );
        return result.status ?? 1;
      }
      writeFileSync(this.baselinePath, DiagnosticBaseline.serialize(currentCounts));
      console.log(
        `typecheck-gate: wrote ${currentCounts.size} baseline fingerprint(s) covering ${diagnostics.length} diagnostic instance(s) to ${this.baselinePath}`,
      );
      return 0;
    }

    const baseline = DiagnosticBaseline.readFrom(this.baselinePath);
    const newDiagnostics = [];
    for (const [fingerprint, count] of currentCounts) {
      const newCount = count - baseline.countFor(fingerprint);
      if (newCount <= 0) continue;
      const instances = instancesByFingerprint.get(fingerprint).sort((a, b) => a.line - b.line);
      for (const instance of instances.slice(-newCount)) {
        newDiagnostics.push(instance);
      }
    }

    const stale = baseline.staleFingerprints(currentCounts);
    const sortedNewDiagnostics = newDiagnostics.sort((a, b) =>
      a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code) || a.message.localeCompare(b.message),
    );
    this.reporter.report(this.project, sortedNewDiagnostics, stale);

    if (sortedNewDiagnostics.length > 0) {
      console.error(`\ntypecheck-gate: ${sortedNewDiagnostics.length} new TypeScript error(s) not in baseline ${this.baselinePath}:`);
      for (const diagnostic of sortedNewDiagnostics) {
        console.error(`  ${diagnostic.file}(${diagnostic.line}): ${diagnostic.code}: ${diagnostic.message}`);
      }
      return 1;
    }

    if (result.status !== 0 && diagnostics.length === 0) {
      console.error(`typecheck-gate: yarn tsc --project ${this.project} exited ${result.status} with no parsed diagnostics — treating as a hard failure.`);
      return result.status ?? 1;
    }

    if (diagnostics.length > 0) {
      console.log(`typecheck-gate: ${diagnostics.length} pre-existing error(s) remain within baseline for ${this.project} — no new errors.`);
    }

    if (stale.length > 0) {
      console.log(
        `typecheck-gate: ${stale.length} baseline entr${stale.length === 1 ? 'y is' : 'ies are'} now stale (fixed) for ${this.project} — regenerate the baseline when convenient.`,
      );
    }
    return 0;
  }
}

function parseArgs(argv) {
  const options = { extraArgs: [], writeBaseline: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--project') options.project = argv[++i];
    else if (arg === '--baseline') options.baselinePath = argv[++i];
    else if (arg === '--write-baseline') options.writeBaseline = true;
    else if (arg === '--') options.extraArgs.push(...argv.slice(i + 1)), (i = argv.length);
    else options.extraArgs.push(arg);
  }
  if (!options.project || !options.baselinePath) {
    throw new Error('Usage: typecheck-gate.mjs --project <tsconfig> --baseline <file> [--write-baseline] [-- <extra tsc args>]');
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseArgs(process.argv.slice(2));
  const reporter = new GitHubAnnotationReporter({
    githubActions: process.env.GITHUB_ACTIONS === 'true',
    summaryPath: process.env.GITHUB_STEP_SUMMARY,
    changedFiles: ChangedFiles.readFrom(process.env.TYPECHECK_GATE_CHANGED_FILES),
  });
  const gate = new TypecheckBaselineGate({ ...options, reporter });
  process.exitCode = gate.run();
}
