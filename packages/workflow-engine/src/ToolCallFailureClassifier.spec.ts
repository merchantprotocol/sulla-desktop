// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: a tool-call or function that failed fails the workflow step, with its real message (W2)
// Asked: 2026-12-28 · Source: Workflow Engine Stability BRIEF W2 · PR #4682
// Catches: a failed exec checkpointed as success, the #4521 lost-message bug ({success:false,result}),
//          and check_agent_jobs data about a failed job being mistaken for a tool failure.

import { describe, expect, it } from 'vitest';

import { FailureMessageSanitizer } from './FailureMessageSanitizer.js';
import { ToolCallFailureClassifier } from './ToolCallFailureClassifier.js';

const classifier = new ToolCallFailureClassifier();

describe('ToolCallFailureClassifier — failures', () => {
  it('keeps the message of a BaseTool failure nested in a successful Tool API envelope', () => {
    // risk: data accuracy — regression for #4521, which read responseString and lost the message.
    const failure = classifier.classify({
      success: true,
      result:  { toolName: 'exec', success: false, result: 'Command failed with exit code 2:\nsh: cd: /mnt/worktrees/missing: No such file' },
    });

    expect(failure).toMatchObject({ reason: 'success_false', exitCode: 2 });
    expect(failure?.message).toContain('No such file');
  });

  it.each([
    ['successBoolean false', { successBoolean: false, responseString: 'x' }, { reason: 'success_false', message: 'x' }],
    ['ok false', { ok: false, error: 'bad' }, { reason: 'ok_false', message: 'bad' }],
    ['non-zero exitCode', { exitCode: 2, stderr: 'oops' }, { reason: 'exit_code', message: 'Exit code 2: oops', exitCode: 2 }],
    ['bare error object', { error: { message: 'nope' } }, { reason: 'error_payload', message: 'nope' }],
    ['command failed text', 'Command failed with exit code 3', { reason: 'command_failed_text', exitCode: 3 }],
    ['function_run outputs ok:false', { success: true, result: { toolName: 'function_run', success: true, result: 'log', outputs: { ok: false, error: 'soft' } } }, { reason: 'ok_false', message: 'soft' }],
    ['success false without detail', { success: false }, { message: 'Tool reported failure without details.' }],
  ])('flags %s', (_name, result, expected) => {
    // risk: data accuracy — a failed tool must not become a green node.
    expect(classifier.classify(result)).toMatchObject(expected);
    expect(classifier.isFailure(result)).toBe(true);
  });

  it('redacts secrets in a JSON-string failure', () => {
    // risk: privacy — failure text lands in checkpoints and digests.
    expect(classifier.classify('{"success":false,"error":"token=abc123"}')?.message).toBe('token=[REDACTED]');
  });
});

describe('ToolCallFailureClassifier — not failures', () => {
  it.each([
    ['check_agent_jobs view of a failed job', { success: true, result: { toolName: 'check_agent_jobs', success: true, result: JSON.stringify({ jobId: 'j', status: 'failed', error: 'agent failed' }) } }],
    ['plain success', { success: true, result: 'ok' }],
    ['domain status failed', { status: 'failed' }],
    ['exit code zero', { exit_code: 0 }],
    ['null error', { error: null }],
    ['empty error', { error: '' }],
    ['output that mentions a failure', 'The earlier check failed; this run succeeded.'],
  ])('does not flag %s', (_name, result) => {
    // risk: data accuracy — inspection tools legitimately return status:failed as data.
    expect(classifier.classify(result)).toBeUndefined();
    expect(classifier.isFailure(result)).toBe(false);
  });
});

describe('FailureMessageSanitizer', () => {
  const sanitizer = new FailureMessageSanitizer();

  it.each([
    ['Authorization header', 'Authorization: Bearer abcdef0123456789', 'abcdef0123456789'],
    ['Anthropic key', 'key sk-ant-api03-abcdefghijklmnop failed', 'sk-ant-api03-abcdefghijklmnop'],
    ['GitHub token', 'push with ghp_abcdefghijklmnopqrstuvwxyz0123 refused', 'ghp_abcdefghijklmnopqrstuvwxyz0123'],
    ['URL credentials', 'clone https://user:hunter2@github.com/x failed', 'hunter2'],
    ['JWT', 'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'dozjgNryP4J3jVmNHl0w5N'],
  ])('redacts a %s', (_name, input, secret) => {
    // risk: privacy
    const output = sanitizer.sanitize(input);
    expect(output).not.toContain(secret);
    expect(output).toContain('[REDACTED]');
  });

  it('leaves ordinary text alone and bounds long text to 500 chars ending with an ellipsis', () => {
    // risk: privacy / data accuracy
    expect(sanitizer.sanitize('basic configuration')).toBe('basic configuration');
    const long = sanitizer.sanitize('x'.repeat(2000));
    expect(long.length).toBeLessThanOrEqual(500);
    expect(long.endsWith('…')).toBe(true);
  });
});
