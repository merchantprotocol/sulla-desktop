// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: a workflow step that got a provider quota banner instead of an answer fails the run (W3)
// Asked: 2026-12-28 · Source: Workflow Engine Stability BRIEF W3 + Opus plan review must-fix 2 · PR #4682
// Catches: "Individual quota reached. Resets in 76h50m34s" stored as a green step, or a real report
//          that merely mentions a rate limit failing the run (false positive).

import { describe, expect, it } from 'vitest';

import { WorkflowQuotaError, WorkflowQuotaErrorDetector } from './WorkflowQuotaErrorDetector.js';

const detector = new WorkflowQuotaErrorDetector();

describe('WorkflowQuotaErrorDetector.detect — provider banners', () => {
  it('flags the Antigravity banner and parses 76h50m34s as 276634 seconds', () => {
    // risk: data accuracy — a quota banner must never be stored as the step result.
    const match = detector.detect('⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 76h50m34s.');

    expect(match).toMatchObject({ rule: 'antigravity_quota', kind: 'quota', retryAfterSeconds: 276634, resetLabel: '76h50m34s' });
  });

  it('flags the bare Antigravity banner without a warning symbol', () => {
    // risk: data accuracy
    expect(detector.detect('Individual quota reached. Resets in 76h50m34s')).toMatchObject({ retryAfterSeconds: 276634 });
    expect(detector.detect('Team quota exceeded')).toMatchObject({ rule: 'antigravity_quota' });
    expect(detector.detect('Workspace quota reached')).toMatchObject({ rule: 'antigravity_quota' });
  });

  it('flags the Codex usage-limit banner with a day/hour reset', () => {
    // risk: data accuracy
    expect(detector.detect('You\'ve hit your usage limit. Upgrade to Pro or try again in 2 days 3 hours.'))
      .toMatchObject({ rule: 'codex_usage_limit', retryAfterSeconds: 183600 });
  });

  it('flags the Claude limit banner and the AgentNode error prefix', () => {
    // risk: data accuracy
    expect(detector.detect('You\'ve reached your limit · resets 3pm')).toMatchObject({ rule: 'claude_limit_resets' });
    expect(detector.detect(`${ WorkflowQuotaErrorDetector.AGENT_ERROR_MESSAGE_PREFIX }: boom`))
      .toMatchObject({ rule: 'agent_error_prefix', kind: 'agent_error' });
  });

  it('flags a short generic banner that carries a provider cue or provider name', () => {
    // risk: data accuracy
    expect(detector.detect('Rate limit exceeded. Try again in 30s.')).toMatchObject({ rule: 'generic_rate_limit', retryAfterSeconds: 30 });
    expect(detector.detect('429 Too Many Requests from OpenAI')).toMatchObject({ rule: 'generic_too_many_requests', provider: 'OpenAI' });
  });

  it('reads a thin single-field wrapper but never a multi-field contract payload', () => {
    // risk: data accuracy — a contract that reports on quotas is data, not a banner.
    expect(detector.detect({ output: 'Individual quota reached.' })).toMatchObject({ rule: 'antigravity_quota' });
    expect(detector.detect({ content: [{ type: 'text', text: 'Individual quota reached.' }] })).toMatchObject({ rule: 'antigravity_quota' });
    expect(detector.detect({ status: 'completed', summary: 'Individual quota reached', output: { tenants: 3 } })).toBeUndefined();
  });
});

describe('WorkflowQuotaErrorDetector.detect — S4 #4690 start-anchored banners', () => {
  it.each([
    ['Claude "hit your limit"', 'You\'ve hit your limit · resets 3pm'],
    ['Codex not included in plan', 'Codex isn\'t included in the connected ChatGPT account\'s plan.'],
    ['Claude not included in plan', 'Claude isn\'t included in the connected Claude account\'s plan.'],
    ['Codex usage limit on the connected account', 'Codex usage limit reached on the connected ChatGPT account.'],
    ['an Agent error: terminal error', 'Agent error: provider returned 500'],
  ])('flags %s', (_name, text) => {
    // risk: data accuracy — these terminal provider messages must fail the step, not become its answer.
    expect(detector.detect(text)).toBeDefined();
  });

  it('still flags a generic rate limit with a cue that opens the message', () => {
    expect(detector.detect('Rate limit exceeded. Try again in 30s.')).toBeDefined();
  });

  it('does not flag "Agent error:" quoted mid-message', () => {
    // risk: data accuracy — only text that starts with the terminal error prefix counts.
    expect(detector.detect('The log shows Agent error: provider returned 500 yesterday, now fixed.')).toBeUndefined();
  });
});

describe('WorkflowQuotaErrorDetector.detect — false positives stay green', () => {
  it.each([
    ['generic phrase without a cue', 'Rate limit exceeded'],
    ['agent report about a customer rate limit', 'Rate limit exceeded on /v1/orders for 3 tenants since 02:00 UTC. Top offender is tenant 42; recommend raising the bucket.'],
    ['banner phrase not at the start', 'The report: individual quota reached zero for team A.'],
    ['two paragraphs', 'Summary of the night.\n\nWe saw a rate limit on the API; try again in 5m was the advice.'],
    ['longer than 300 chars', `Rate limit hit on the partner API, try again in 5m. ${ 'Details follow about the batch. '.repeat(12) }`],
    ['empty', '   '],
    // S4 #4690: generic phrases count only when they open the message and are not negated.
    ['a GitHub API rate-limit status line (S4)', 'GitHub API rate limit: 4,812 of 5,000 remaining; resets in 42m.'],
    ['a negated usage limit (S4)', 'No problems today. Claude usage limit not reached this week.'],
  ])('does not flag %s', (_name, text) => {
    // risk: data accuracy — a legitimate answer must not fail the run.
    expect(detector.detect(text)).toBeUndefined();
  });

  it('ignores non-text values', () => {
    // risk: data accuracy
    expect(detector.detect(42)).toBeUndefined();
    expect(detector.detect(null)).toBeUndefined();
    expect(detector.detect(['Individual quota reached'])).toBeUndefined();
  });
});

describe('WorkflowQuotaErrorDetector.detectEnvelope — job metadata only', () => {
  it('flags an active provider quota wait on a task', () => {
    // risk: availability — a job parked on quota must fail fast, not wait 76h.
    expect(detector.detectEnvelope({ status: 'parked', tasks: [{ providerQuotaWaitActive: true }] }))
      .toMatchObject({ rule: 'provider_quota_wait_active' });
  });

  it('flags a failed job whose error carries a quota code', () => {
    // risk: availability
    expect(detector.detectEnvelope({ status: 'failed', error: { code: 'usage_limit_reached' } }))
      .toMatchObject({ rule: 'envelope_usage_limit_reached' });
  });

  it('does not flag a plain failure or a quota code on a completed job', () => {
    // risk: data accuracy
    expect(detector.detectEnvelope({ status: 'failed', error: 'boom' })).toBeUndefined();
    expect(detector.detectEnvelope({ status: 'completed', code: 'quota_exceeded' })).toBeUndefined();
    expect(detector.detectEnvelope('Individual quota reached')).toBeUndefined();
  });
});

describe('WorkflowQuotaErrorDetector.parseResetDuration', () => {
  it('parses compound, word and retry-after durations', () => {
    // risk: data accuracy — "76h50m34s" must never become 765034.
    expect(detector.parseResetDuration('Resets in 76h50m34s')).toEqual({ seconds: 276634, label: '76h50m34s' });
    expect(detector.parseResetDuration('try again in 2 days 3 hours')?.seconds).toBe(183600);
    expect(detector.parseResetDuration('retry-after: 30')).toEqual({ seconds: 30, label: '30s' });
    expect(detector.parseResetDuration('no duration here')).toBeUndefined();
  });
});

describe('WorkflowQuotaError', () => {
  it('names the node, the reset in seconds, and redacts secrets', () => {
    // risk: privacy — the failure text is persisted in checkpoints and digests.
    const match = detector.detect('Individual quota reached. Resets in 76h50m34s. token=abc123secret');
    if (!match) throw new Error('expected a quota match');
    const error = new WorkflowQuotaError('Scan', match, 'n1');

    expect(error.message).toContain('Node "Scan" failed');
    expect(error.message).toContain('276634s');
    expect(error.message).not.toContain('abc123secret');
    expect(error.nodeId).toBe('n1');
  });
});
