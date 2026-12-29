// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { WorkspaceNeedPolicy } from '@pkg/agent/services/workspaces/WorkspaceNeedPolicy';

const policy = new WorkspaceNeedPolicy();
const code = { config: { workspace: 'code' } };

describe('WorkspaceNeedPolicy.decide', () => {
  // Story: sandboxing stays / W8 shared and sandboxed coexist: explicit Run sandboxed always wins
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('sandboxed override true beats definition false, and false beats definition true', () => {
    expect(policy.decide({ ...code, run_sandboxed: false }, { kind: 'delegated', sandboxedOverride: true, repo: 'acme/widgets' }).mode).toBe('sandboxed');
    expect(policy.decide({ ...code, run_sandboxed: true }, { kind: 'delegated', sandboxedOverride: false, repo: 'acme/widgets' }).mode).toBe('shared');
    expect(policy.decide({ ...code, run_sandboxed: true }, { kind: 'delegated', repo: 'acme/widgets' }).mode).toBe('sandboxed');
  });

  // Story: W8 coexistence: code agents with a repo share, without a repo keep today's own container
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('code + valid repo is shared with branch; invalid branch is dropped; no repo falls back to sandboxed', () => {
    const withBranch = policy.decide(code, { kind: 'delegated', repo: 'https://github.com/acme/widgets', branch: 'feat/x' });
    expect(withBranch).toMatchObject({ mode: 'shared', repo: 'acme/widgets', branch: 'feat/x' });
    const badBranch = policy.decide(code, { kind: 'delegated', repo: 'acme/widgets', branch: 'bad branch;rm -rf' });
    expect(badBranch.mode).toBe('shared');
    expect((badBranch as any).branch).toBeUndefined();
    expect(policy.decide(code, { kind: 'delegated' }).mode).toBe('sandboxed');
  });

  // Story: sandboxing stays: agents that never touch code get no workspace
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('memory writers, vm run location, subconscious and excluded workspace section get none', () => {
    const launch = { kind: 'delegated' as const, repo: 'acme/widgets' };
    expect(policy.decide(code, { kind: 'memory-writer', repo: 'acme/widgets' }).mode).toBe('none');
    expect(policy.decide({ ...code, run_location: 'vm' }, launch).mode).toBe('none');
    expect(policy.decide({ config: { type: 'subconscious' } }, launch).mode).toBe('none');
    expect(policy.decide({ config: { exclude_sections: ['workspace'] } }, launch).mode).toBe('none');
    expect(policy.decide({ config: { workspace: 'none' }, slug: 'sonnet-worker' }, launch).mode).toBe('none');
  });

  // Story: sandboxing stays: only checkout-writing tools or catalog code agents get a workspace
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('workspaceOverride beats config; tool list and catalog decide the rest', () => {
    const launch = { kind: 'delegated' as const, repo: 'acme/widgets' };
    expect(policy.decide({ config: { workspace: 'none' } }, { ...launch, workspaceOverride: 'code' }).mode).toBe('shared');
    expect(policy.decide({ allowed_tools: ['git_commit'] }, launch).mode).toBe('shared');
    expect(policy.decide({ allowed_tools: ['git_status', 'git_log'] }, launch).mode).toBe('none');
    expect(policy.decide({ slug: 'sonnet-worker' }, launch).mode).toBe('shared');
    expect(policy.decide({ slug: 'account-manager' }, launch).mode).toBe('none');
  });
});

describe('WorkspaceNeedPolicy rule order', () => {
  const launch = { kind: 'delegated' as const, repo: 'acme/widgets' };

  // Story: sandboxing stays: precedence is fixed so an explicit choice is never overridden by a guess
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('memory-writer beats sandboxed, sandboxed beats vm location, vm beats workspace override', () => {
    expect(policy.decide({ ...code, run_sandboxed: true }, { kind: 'memory-writer', repo: 'acme/widgets' }).rule).toBe('memory-writer');
    expect(policy.decide({ ...code, run_sandboxed: true, run_location: 'vm' }, launch).rule).toBe('sandboxed');
    expect(policy.decide(code, { ...launch, workspaceOverride: 'code' }).mode).toBe('shared');
    expect(policy.decide({ ...code, run_location: 'vm' }, { ...launch, workspaceOverride: 'code' }).rule).toBe('vm-run-location');
  });

  // Story: sandboxing stays: need sources are consulted override > config > subconscious > excluded > tools > catalog
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('need sources win in order', () => {
    const base = { slug: 'sonnet-worker', allowed_tools: ['git_commit'] };
    expect(policy.decide({ ...base, config: { workspace: 'none' } }, { ...launch, workspaceOverride: 'code' }).rule).toBe('launch-override');
    expect(policy.decide({ ...base, config: { workspace: 'none', type: 'subconscious' } }, launch).rule).toBe('definition-config');
    expect(policy.decide({ ...base, config: { type: 'subconscious' } }, launch).rule).toBe('subconscious');
    expect(policy.decide({ ...base, config: { exclude_sections: ['workspace'] } }, launch).rule).toBe('workspace-section-excluded');
    expect(policy.decide({ ...base }, launch).rule).toBe('tool-list');
    expect(policy.decide({ slug: 'sonnet-worker', allowed_tools: ['git_status'] }, launch).mode).toBe('none');
    expect(policy.decide({ slug: 'sonnet-worker' }, launch).rule).toBe('code-agent-catalog');
    expect(policy.decide({ slug: 'account-manager' }, launch).rule).toBe('default-none');
  });
});

describe('WorkspaceNeedPolicy github category grants', () => {
  const launch = { kind: 'delegated' as const, repo: 'acme/widgets' };

  // Story: sandboxing stays: an agent allowed the whole github tool category can commit and push, so it gets a worktree; API-only tools do not
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: a github/* agent with no workspace to commit in, or API-only agents given a shared worktree
  it.each(['github/*', 'github', '*'])('allowed_tools %s counts as code', (tool) => {
    expect(policy.decide({ allowed_tools: [tool] }, launch).mode).toBe('shared');
  });

  it('individual github API tools alone are not code', () => {
    expect(policy.decide({ allowed_tools: ['github_read_file', 'github_create_pr'] }, launch).mode).toBe('none');
  });
});
