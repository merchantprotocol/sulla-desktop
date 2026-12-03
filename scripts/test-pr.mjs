// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

// Keeps the last N non-blank lines of a child's output so a failure can be
// summarized in one annotation. Output is still streamed through unchanged.
export class OutputTail {
  constructor(maxLines = 20) {
    this.maxLines = maxLines;
    this.lines = [];
    this.partial = '';
  }

  push(chunk) {
    const parts = (this.partial + String(chunk)).split(/\r?\n/);
    this.partial = parts.pop() ?? '';
    for (const line of parts) this.append(line);
  }

  append(line) {
    if (!line.trim()) return;
    this.lines.push(line);
    if (this.lines.length > this.maxLines) this.lines.shift();
  }

  text() {
    const lines = this.partial.trim() ? [...this.lines, this.partial].slice(-this.maxLines) : this.lines;
    return lines.join('\n');
  }
}

// A child command that failed, with the tail of what it printed.
export class CommandFailedError extends Error {
  constructor(command, args, code, tail = '') {
    super(`${ command } exited ${ code }`);
    this.command = command;
    this.args = args;
    this.code = code;
    this.tail = tail;
  }

  get commandLine() {
    return [this.command, ...this.args].join(' ');
  }
}

// Prints failures as GitHub `::error` workflow commands, so the cause shows up
// as an annotation (readable through the check-run API) and not only in the
// job log. Escaping follows the Actions toolkit: data escapes % CR LF;
// property values additionally escape : and ,.
export class CiFailureReporter {
  static title = 'test-pr';
  static ansiPattern = /\u001b\[[0-?]*[ -/]*[@-~]/g;
  static maxAnnotationLength = 4_000;

  constructor({ write = text => process.stdout.write(text) } = {}) {
    this.write = write;
  }

  static escapeData(value) {
    return String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  }

  static escapeProperty(value) {
    return CiFailureReporter.escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
  }

  static clean(value) {
    return String(value ?? '').replace(CiFailureReporter.ansiPattern, '').trim();
  }

  format(what, detail = '') {
    const body = [CiFailureReporter.clean(what), CiFailureReporter.clean(detail)].filter(Boolean).join(': ');
    const limited = body.length > CiFailureReporter.maxAnnotationLength
      ? `…${ body.slice(-CiFailureReporter.maxAnnotationLength) }`
      : body;
    return `::error title=${ CiFailureReporter.escapeProperty(CiFailureReporter.title) }::${ CiFailureReporter.escapeData(limited) }\n`;
  }

  describe(what, error) {
    if (error instanceof CommandFailedError) {
      const detail = `${ error.commandLine } exited ${ error.code }`;
      return this.format(what, error.tail ? `${ detail }:\n${ error.tail }` : `${ detail } (no output)`);
    }
    if (error instanceof Error) return this.format(what, error.stack ?? error.message);
    return this.format(what, String(error));
  }

  report(what, error) {
    this.write(this.describe(what, error));
  }

  installProcessHandlers(proc = process) {
    const handle = label => error => {
      this.report(label, error);
      console.error(error);
      proc.exitCode = 1;
    };
    proc.on('uncaughtException', handle('test-pr.mjs crashed (uncaught exception)'));
    proc.on('unhandledRejection', handle('test-pr.mjs crashed (unhandled rejection)'));
  }
}

class ProcessRunner {
  constructor({ spawnProcess = spawn, clock = performance, output = console } = {}) {
    this.spawnProcess = spawnProcess;
    this.clock = clock;
    this.output = output;
  }

  async run(command, args, deadline) {
    const remaining = deadline - this.clock.now();
    if (remaining <= 0) throw new Error('TEST_BUDGET_EXCEEDED');
    await new Promise((resolve, reject) => {
      const child = this.spawnProcess(command, args, { detached: true, stdio: ['inherit', 'pipe', 'pipe'] });
      const tail = this.tee(child);
      let finished = false;
      const timer = setTimeout(() => {
        if (finished) return;
        try { process.kill(-child.pid, 'SIGTERM') } catch {}
        setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 250).unref();
        reject(Object.assign(new Error('TEST_BUDGET_EXCEEDED'), { tail: tail.text(), commandLine: [command, ...args].join(' ') }));
      }, remaining);
      child.once('error', error => { finished = true; clearTimeout(timer); reject(error) });
      child.once('exit', (code, signal) => {
        finished = true;
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new CommandFailedError(command, args, code ?? signal, tail.text()));
      });
    });
  }

  // Streams the child's stdout/stderr through unchanged and returns a tail of both.
  tee(child, { stdout = true } = {}) {
    const tail = new OutputTail();
    if (stdout && child.stdout) child.stdout.on('data', chunk => { tail.push(chunk); process.stdout.write(chunk) });
    if (child.stderr) child.stderr.on('data', chunk => { tail.push(chunk); process.stderr.write(chunk) });
    return tail;
  }

  capture(command, args) {
    return new Promise((resolve, reject) => {
      let stdout = '';
      const child = this.spawnProcess(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const tail = this.tee(child, { stdout: false });
      child.stdout.on('data', chunk => { stdout += chunk });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve(stdout.trim()) : reject(new CommandFailedError(command, args, code, tail.text())));
    });
  }
}

class ChangedFileSelector {
  constructor(processRunner, baseRef = process.env.TEST_PR_BASE_REF ?? 'origin/main') {
    this.processRunner = processRunner;
    this.baseRef = baseRef;
  }

  async select() {
    const mergeBase = await this.processRunner.capture('git', ['merge-base', this.baseRef, 'HEAD']);
    const outputs = await Promise.all([
      this.processRunner.capture('git', ['diff', '--name-only', '--diff-filter=ACMR', mergeBase, '--']),
      this.processRunner.capture('git', ['diff', '--name-only', '--diff-filter=ACMR', '--']),
      this.processRunner.capture('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '--']),
    ]);
    return [...new Set(outputs.flatMap(value => value.split('\n')).filter(Boolean))].sort();
  }
}

class PerPrTestRunner {
  static budgetMs = 60_000;
  static smokeSpecs = [
    'pkg/sulla-desktop/agent/tests/Characterization/ModelRouting/modelRouting.spec.ts',
    'pkg/sulla-desktop/agent/tests/Characterization/Workflows/ExtensionHooks.spec.ts',
    'pkg/sulla-desktop/agent/tests/Unit/Repositories/AgentJobRepository.spec.ts',
  ];

  // vitestArgs: extra CLI args forwarded to vitest (e.g. CI's --reporter flags).
  constructor({ processRunner = new ProcessRunner(), selector, clock = performance, output = console, vitestArgs = process.argv.slice(2), reporter = new CiFailureReporter() } = {}) {
    this.processRunner = processRunner;
    this.reporter = reporter;
    this.stage = 'test-pr.mjs failed';
    this.vitestArgs = vitestArgs;
    this.selector = selector ?? new ChangedFileSelector(processRunner);
    this.clock = clock;
    this.output = output;
  }

  requiresSmoke(files) {
    return files.some(file => /(^|\/)(package\.json|yarn\.lock|vitest[^/]*|test[^/]*config|scripts\/test-pr\.mjs)$/.test(file)
      || file.includes('/tests/Support/') || file.includes('/test-kit/') || file.includes('/test-utils/'));
  }

  async run() {
    const started = this.clock.now();
    const deadline = started + PerPrTestRunner.budgetMs;
    try {
      this.stage = 'architecture guard failed';
      await this.processRunner.run('node', ['scripts/architecture-guard/guard.mjs'], deadline);
      this.stage = 'changed-file selection failed';
      const files = await this.selector.select();
      this.stage = 'test-pr.mjs failed';
      this.output.log(`Changed files (${ files.length }): ${ files.join(', ') || '(none)' }`);
      const proofDelay = Number.parseInt(process.env.TEST_PR_BUDGET_PROOF_DELAY_MS ?? '0', 10);
      if (proofDelay > 0) await this.processRunner.run(process.execPath, ['-e', `setTimeout(() => {}, ${ proofDelay })`], deadline);
      if (files.length > 0) {
        const changedSpecs = files.filter(file => file.endsWith('.spec.ts'));
        const selection = this.requiresSmoke(files)
          ? ['run', '--config', 'vitest.agent.config.mts', ...new Set([...PerPrTestRunner.smokeSpecs, ...changedSpecs])]
          : ['related', ...files, '--run', '--config', 'vitest.agent.config.mts'];
        this.output.log(this.requiresSmoke(files) ? 'Sensitive test infrastructure changed; running the fast smoke set.' : 'Running related specs only.');
        this.stage = 'vitest failed';
        await this.processRunner.run('yarn', ['vitest', ...selection, ...this.vitestArgs], deadline);
      }
      this.output.log(`Per-PR tests completed in ${ ((this.clock.now() - started) / 1_000).toFixed(2) }s (budget: 60s).`);
    } catch (error) {
      if (error instanceof Error && error.message === 'TEST_BUDGET_EXCEEDED') {
        this.output.error("TEST BUDGET EXCEEDED: per-PR tests took >60s — make them faster, don't raise the budget (see ARCHITECTURE-GUARD.md)");
        this.reporter.report('TEST BUDGET EXCEEDED (>60s) during: ' + this.stage.replace(/ failed$/, ''), [error.commandLine, error.tail].filter(Boolean).join(':\n'));
      } else {
        this.output.error(error);
        this.reporter.report(this.stage, error);
      }
      process.exitCode = error instanceof Error && error.message === 'TEST_BUDGET_EXCEEDED' ? 124 : 1;
    }
  }
}

export { ProcessRunner, ChangedFileSelector, PerPrTestRunner };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  new CiFailureReporter().installProcessHandlers();
  await new PerPrTestRunner().run();
}
