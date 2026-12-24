// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { describe, expect, it, vi } from 'vitest';

import { FallbackAgentImageProvider } from '@pkg/agent/services/workspaces/FallbackAgentImageProvider';
import { PresentAgentImageProvider } from '@pkg/agent/services/workspaces/PresentAgentImageProvider';

const ok = (image: string) => ({ image: vi.fn(async() => image) });
const fail = (message: string) => ({ image: vi.fn(async() => { throw new Error(message) }) });

describe('FallbackAgentImageProvider', () => {
  // Story: no lost work: reset_workspace and run_branch_tests keep working before the labelled image exists
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: a reset aborting (or the fallback masking a good labelled image) when an image is available
  it('uses the labelled image first and never touches the fallback when it works', async() => {
    const fallback = ok('present:1');
    expect(await new FallbackAgentImageProvider(ok('labelled:1'), fallback).image()).toBe('labelled:1');
    expect(fallback.image).not.toHaveBeenCalled();
  });

  it('falls back to the present image when the labelled one fails', async() => {
    expect(await new FallbackAgentImageProvider(fail('no label'), ok('present:1')).image()).toBe('present:1');
  });

  it('when both fail, names both causes', async() => {
    await expect(new FallbackAgentImageProvider(fail('no label'), fail('not in VM')).image()).rejects.toThrow(/not in VM.*no label/);
  });
});

describe('PresentAgentImageProvider', () => {
  // Story: no lost work: the fallback image is only ever an image already in the guest; it never pulls or builds
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: returning an image that is not in the VM, or pulling one mid-reset
  it('returns the resolved image when the guest has it and throws a clear error when not', async() => {
    const resolver = { resolve: () => ({ image: 'sulla-agent:test' }) } as any;
    const present = new PresentAgentImageProvider({ run: vi.fn(async() => '') } as any, resolver);
    expect(await present.image()).toBe('sulla-agent:test');
    const missing = new PresentAgentImageProvider({ run: vi.fn(async() => { throw new Error('No such image') }) } as any, resolver);
    await expect(missing.image()).rejects.toThrow(/sulla-agent:test is not in the Sulla VM/);
  });
});
