// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { AgentDefinitionToolPolicy } from '../../../services/AgentDefinitionToolPolicy';

describe('AgentDefinitionToolPolicy', () => {
  const policy = new AgentDefinitionToolPolicy();

  it('treats an empty definition list as full container tool access', () => {
    // risk: permissions — a graph-authored allowlist must not silently restrict the default container.
    const metadata = { allowedToolNames: ['files/search'], agent: { tools: [] } };
    expect(policy.definitionToolNames(metadata)).toBeNull();
    expect(policy.scopes(metadata)).toEqual(['*']);
  });

  it('honors exactly the non-empty custom definition list', () => {
    // risk: permissions — custom definition limits must not be lost on the container CLI path.
    const metadata = { allowedToolNames: ['exec'], agent: { tools: ['files/search', 'github/list_prs', 'files/search'] } };
    expect(policy.definitionToolNames(metadata)).toEqual(['files/search', 'github/list_prs']);
    expect(policy.scopes(metadata)).toEqual(['files/search', 'github/list_prs']);
    expect(policy.allows(metadata, 'files/search')).toBe(true);
    expect(policy.allows(metadata, 'docker/ps')).toBe(false);
  });

  it('keeps exec as a full catalog grant when a definition also lists named tools', () => {
    // risk: permissions — a definition containing exec must retain its historical full-catalog grant.
    const metadata = { agent: { tools: ['exec', 'files_read'] } };
    expect(policy.definitionToolNames(metadata)).toBeNull();
    expect(policy.scopes(metadata)).toEqual(['*']);
    expect(policy.allows(metadata, 'github/list_prs')).toBe(true);
    expect(policy.allows(metadata, 'docker/ps')).toBe(true);
  });

  // Story: Jonathon's spawned workers inherit the generic integration proxy without widening explicit agent allowlists
  // Asked: 2026-12-14 · Source: ACCEPTANCE-vault-hands-over-values.md V4/V6
  // Catches: a default or exec-enabled worker receiving a lease that cannot dispatch the proxy, or a restricted worker gaining it
  it('issues proxy dispatch scope only through the inherited unrestricted catalog', () => {
    expect(policy.scopes(undefined)).toEqual(['*']);
    expect(policy.allows(undefined, 'integration_proxy/request')).toBe(true);
    expect(policy.scopes({ agent: { tools: ['exec'] } })).toEqual(['*']);
    expect(policy.allows({ agent: { tools: ['exec'] } }, 'integration_proxy/request')).toBe(true);
    expect(policy.scopes({ agent: { tools: ['files/search'] } })).toEqual(['files/search']);
    expect(policy.allows({ agent: { tools: ['files/search'] } }, 'integration_proxy/request')).toBe(false);
  });
});
