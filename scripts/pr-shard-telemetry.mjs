// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { appendFileSync, writeFileSync, writeSync } from 'node:fs';
import { relative } from 'node:path';
import { BaseSequencer } from 'vitest/node';
import { AgentRelatedPlan } from './agent-related-plan.mjs';

class ShardAnnotation {
  static emit(title, message) {
    // Commit the line to the inherited job stream before the test process can
    // be killed. Telemetry failure must not affect the test outcome.
    try { writeSync(1, `::notice title=${title}::processElapsedMs=${Math.floor(process.uptime() * 1000)} ${message}\n`) } catch {}
  }

  static moduleId(moduleId) {
    const name = relative(process.cwd(), moduleId).replace(/\\/g, '/');
    return !name.startsWith('../') && /^[A-Za-z0-9_./-]{1,200}$/.test(name) ? name : 'unavailable';
  }
}

export class AgentShardSequencer extends BaseSequencer {
  async shard(specifications) {
    const selected = await super.shard(specifications);
    const { index, count } = this.ctx.config.shard;
    ShardAnnotation.emit('PR-test-shard-inventory',
      `shard=${index}/${count} groupPoolCandidateCount=${specifications.length} selectedCount=${selected.length}`);
    return selected;
  }
}

function decodeWorkflowData(value) {
  return value.replace(/%0D/g, '\r').replace(/%0A/g, '\n').replace(/%3A/g, ':').replace(/%2C/g, ',').replace(/%25/g, '%');
}

function escapeWorkflowData(value) {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/:/g, '%3A').replace(/,/g, '%2C');
}

function isDetailedUseCaseSpec(file) {
  return file === 'pkg/sulla-desktop/agent/tests/Unit/Services/UseCaseFilesHomeArea.spec.ts' ||
    file === 'pkg/sulla-desktop/agent/tests/Unit/Services/UseCaseFilesPendingRestart.spec.ts';
}

function detailedUseCaseDiagnostic(annotation) {
  const match = /^::error(?:\s+([^:]*))?::([\s\S]*)$/.exec(annotation.trim());
  if (!match) return undefined;
  const fields = Object.fromEntries((match[1] ?? '').split(',').flatMap(field => {
    const separator = field.indexOf('=');
    return separator < 0 ? [] : [[field.slice(0, separator), field.slice(separator + 1)]];
  }));
  const body = decodeWorkflowData(match[2]).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').trim();
  const testFile = /(?:this )?error originated in\s+["'`]([^"'`]+\.spec\.(?:ts|mts|js|mjs))["'`]\s+test file/i.exec(body)?.[1];
  const file = testFile ?? (fields.file ? decodeWorkflowData(fields.file) : undefined);
  if (!isDetailedUseCaseSpec(file)) return undefined;

  const lines = body.split(/\r?\n/);
  const appFrame = lines.find(line => {
    const normalized = line.replace(/\\/g, '/');
    const stackLine = /^\s*❯\s+/.test(line) || /\bat\s+/.test(line);
    const appPath = normalized.includes('pkg/sulla-desktop/main/') ||
      (normalized.includes('pkg/sulla-desktop/agent/') && !normalized.includes('pkg/sulla-desktop/agent/tests/'));
    return stackLine && appPath;
  }) ?? '(no non-test application frame was included in the Vitest failure payload)';
  const causeMarker = lines.findIndex(line => /^\s*(?:caused by|cause)\s*:/i.test(line));
  const cause = causeMarker >= 0
    ? lines.slice(causeMarker).join('\n')
    : '(no nested cause was included in the Vitest failure payload)';
  const testName = [...body.matchAll(/latest test that might(?:'|’)ve caused it is\s+["'`]([^"'`]+)["'`]/gi)]
    .map(result => result[1].trim()).filter(Boolean).join(', ');
  return { file, testName, appFrame, cause, body };
}

function escapeHtml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function compactAnnotation(annotation) {
  const match = /^::error(?:\s+([^:]*))?::([\s\S]*)$/.exec(annotation.trim());
  if (!match) return annotation.trim();
  const fields = Object.fromEntries((match[1] ?? '').split(',').flatMap(field => {
    const separator = field.indexOf('=');
    return separator < 0 ? [] : [[field.slice(0, separator), field.slice(separator + 1)]];
  }));
  const decoded = decodeWorkflowData(match[2]).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  const testFile = /(?:this )?error originated in\s+["'`]([^"'`]+\.spec\.(?:ts|mts|js|mjs))["'`]\s+test file/i.exec(decoded)?.[1];
  const file = testFile ?? (fields.file ? decodeWorkflowData(fields.file) : 'test');
  const line = testFile ? '' : fields.line ? `:${decodeWorkflowData(fields.line)}` : '';
  const implicatedTests = [...decoded.matchAll(/latest test that might(?:'|’)ve caused it is\s+["'`]([^"'`]+)["'`]/gi)]
    .map(result => result[1].trim()).filter(Boolean);
  const firstLine = decoded.split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim();
  const uniqueTests = [...new Set(implicatedTests)];
  const message = uniqueTests.length
    ? `${uniqueTests.map(name => `test "${name}"`).join(', ')}: ${firstLine}`
    : firstLine;
  return `${file}${line} — ${message || fields.title || 'failed'}`;
}

export class AgentTestFailureSummary {
  #annotations = new Set();

  capture(annotation) {
    const line = String(annotation).trimEnd();
    if (line.startsWith('::error')) this.#annotations.add(line);
  }

  flush(write) {
    const annotations = [...this.#annotations];
    const failures = [...new Set(annotations.map(compactAnnotation))];
    if (failures.length) {
      const message = `Agent-tests failures (${failures.length} unique): ${failures.join(' | ')}`;
      write(`::error title=Agent-tests failure summary::${escapeWorkflowData(message)}\n`);
      // Keep the all-failures annotation inside GitHub's per-step cap, while
      // preserving individual file/line annotations for the first nine cases.
      for (const annotation of annotations.slice(0, 9)) write(`${annotation}\n`);

      const details = annotations.map(detailedUseCaseDiagnostic).filter(Boolean);
      if (details.length && process.env.GITHUB_STEP_SUMMARY) {
        const sections = details.map(({ file, testName, appFrame, cause, body }) => {
          const title = testName ? ` — ${escapeHtml(testName)}` : '';
          return `### ${escapeHtml(file)}${title}\n\nFirst app stack frame: ${escapeHtml(appFrame)}\n\nError cause: ${escapeHtml(cause)}\n\n<pre>${escapeHtml(body)}</pre>`;
        });
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Full Vitest details for Use Case specs\n\n${sections.join('\n\n')}\n`);
      }
    }
    return failures;
  }
}

export default class AgentShardProgressReporter {
  #started = 0;
  #completed = 0;
  #lastStarted = 'none';
  #lastCompleted = 'none';
  #failureSummary = new AgentTestFailureSummary();
  #originalStdoutWrite;
  #wrappedStdoutWrite;

  #captureFailureAnnotations() {
    if (process.env.GITHUB_ACTIONS !== 'true') return;
    const stream = process.stdout;
    const originalMethod = stream.write;
    const originalWrite = originalMethod.bind(stream);
    this.#originalStdoutWrite = originalMethod;
    const summary = this.#failureSummary;
    this.#wrappedStdoutWrite = function(chunk, encoding, callback) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString(typeof encoding === 'string' ? encoding : 'utf8') : String(chunk);
      const annotationPattern = /(^|(?<=\n))::error(?:\s|::)[^\r\n]*(?:\r?\n|$)/g;
      const annotations = [...text.matchAll(annotationPattern)];
      if (!annotations.length) return originalWrite(chunk, encoding, callback);
      for (const annotation of annotations) summary.capture(annotation[0]);
      const passthrough = text.replace(annotationPattern, '');
      const done = typeof encoding === 'function' ? encoding : callback;
      if (passthrough) return originalWrite(passthrough, typeof encoding === 'string' ? encoding : undefined, done);
      done?.();
      return true;
    };
    stream.write = this.#wrappedStdoutWrite;
  }

  #flushFailureAnnotations() {
    const stream = process.stdout;
    if (this.#originalStdoutWrite) {
      this.#failureSummary.flush(this.#originalStdoutWrite.bind(stream));
      if (stream.write === this.#wrappedStdoutWrite) stream.write = this.#originalStdoutWrite;
      this.#originalStdoutWrite = undefined;
      this.#wrappedStdoutWrite = undefined;
    }
  }

  onTestRunStart(specs) {
    this.#captureFailureAnnotations();
    const serialized = process.env.SULLA_AGENT_TEST_PLAN;
    if (!serialized) return;
    const plan = AgentRelatedPlan.parse(serialized, process.env.GITHUB_SHA);
    if (plan.route !== 'overflow') return;
    const lane = process.env.SULLA_AGENT_TEST_LANE;
    AgentRelatedPlan.verifyInventory(plan, lane, process.cwd(), specs);
    if (lane === 'full') writeFileSync(process.env.SULLA_AGENT_TEST_RECEIPT, AgentRelatedPlan.digest(plan), { flag: 'wx' });
  }

  onTestModuleStart(testModule) {
    this.#lastStarted = ShardAnnotation.moduleId(testModule.moduleId);
    this.#reportCheckpoint('start', ++this.#started);
  }

  onTestModuleEnd(testModule) {
    this.#lastCompleted = ShardAnnotation.moduleId(testModule.moduleId);
    this.#reportCheckpoint('end', ++this.#completed);
  }

  onTestRunEnd() {
    this.#flushFailureAnnotations();
    this.#emit('run-end');
  }

  #reportCheckpoint(event, count) {
    // Bounded samples even for a very large shard; no timer or teardown
    // required to see the initial tests and later evidence of progress.
    if (count === 3 || (count <= 1024 && (count & (count - 1)) === 0)) this.#emit(event);
  }

  #emit(event) {
    ShardAnnotation.emit('PR-test-shard-progress',
      `event=${event} started=${this.#started} completed=${this.#completed} lastStarted=${this.#lastStarted} lastCompleted=${this.#lastCompleted}`);
  }
}
