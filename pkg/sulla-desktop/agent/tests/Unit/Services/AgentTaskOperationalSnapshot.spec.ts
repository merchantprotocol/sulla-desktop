// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentTaskLastStateSnapshot, AgentTaskWorkspaceInspector } from '../../../app/Services/AgentTaskOperationalSnapshot';

const workspaces: string[] = [];
afterEach(() => { for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true }) });

describe('AgentTaskOperationalSnapshot', () => {
  it('reads the exact Git branch from a real workspace and leaves a non-Git path unknown', async() => {
    // risk: fleet history can point a manager at the wrong work branch after a worker stops.
    const workspace = mkdtempSync(path.join(tmpdir(), 'agent-branch-snapshot-'));
    workspaces.push(workspace);
    execFileSync('git', ['-C', workspace, 'init', '-b', 'fix/worker-stop'], { stdio: 'ignore' });
    const inspector = new AgentTaskWorkspaceInspector();

    await expect(inspector.branch(workspace)).resolves.toBe('fix/worker-stop');
    await expect(inspector.branch(path.join(workspace, 'missing'))).resolves.toBeUndefined();
  });

  it('captures only the latest message as a bounded last-state checkpoint', () => {
    // risk: check_agent_jobs must retain an actionable stopped state without duplicating the full transcript.
    const snapshot = new AgentTaskLastStateSnapshot(() => 123);
    expect(snapshot.capture({ messages: [
      { role: 'assistant', content: 'earlier turn' },
      { role: 'tool', tool_call_id: 'call-1', content: 'tool output' },
    ] })).toEqual({ capturedAt: 123, message: { role: 'tool', content: 'tool output', tool_call_id: 'call-1' } });
  });

  it('truncates oversized final message content before persisting it in the task row', () => {
    // risk: an arbitrarily large tool result bloats the agent_jobs task JSON instead of staying a bounded checkpoint.
    const snapshot = new AgentTaskLastStateSnapshot(() => 123).capture({
      messages: [{ role: 'assistant', content: 'x'.repeat(20_000) }],
    });
    expect(snapshot.message?.content).toBe(`${ 'x'.repeat(12_000) }… [truncated]`);
  });
});
