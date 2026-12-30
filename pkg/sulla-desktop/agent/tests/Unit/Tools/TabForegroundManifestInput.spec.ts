// SPDX-License-Identifier: GPL-2.0-or-later
// Epic #4703 R1 fix (PR #4725): the tab tools accept every foreground spelling a model may send.
import { describe, expect, it } from 'vitest';

import { agentToolManifests } from '@pkg/agent/tools/agents/manifests';
import { browserToolManifests } from '@pkg/agent/tools/browser/manifests';
import { chatToolManifests } from '@pkg/agent/tools/chat/manifests';
import { ToolRegistry } from '@pkg/agent/tools/registry';

const targets = [
  { category: 'browser', name: 'tab', manifests: browserToolManifests, base: { action: 'upsert', url: 'https://example.test' } },
  { category: 'agents', name: 'promote_to_tab', manifests: agentToolManifests, base: { jobId: 'job-1' } },
  { category: 'chat', name: 'launch_agent_tab', manifests: chatToolManifests, base: { agentId: 'worker', brief: 'do it' } },
] as const;

// Story: an agent that asks for the foreground the wrong way still gets its tab (in the background, with the reason why) instead of a failed call
// Asked: 2026-12-28 · Source: epic #4703 R1 review fixes (PR #4725), Jonathon chat Dec 28
// Catches: schema validation rejecting foreground:true / a bare reason string, or stripping deprecated focus:true
describe.each(targets)('$category/$name foreground input', ({ category, name, manifests, base }) => {
  const parse = async(extra: Record<string, unknown>) => {
    const registry = new ToolRegistry();
    registry.registerManifests((manifests as any[]).filter(m => m.name === name));
    const tool: any = await registry.createToolForCategory(category, name);
    tool.setState({ metadata: { threadId: 'thread-1' } });
    return tool.parseInput({ ...base, ...extra });
  };

  it.each([[true], ['Human must watch this demo now']])('accepts foreground: %j', async(foreground) => {
    expect((await parse({ foreground })).foreground).toBe(foreground);
  });

  if (name !== 'tab') {
    it('keeps deprecated focus:true', async() => {
      expect((await parse({ focus: true })).focus).toBe(true);
    });
  }
});
