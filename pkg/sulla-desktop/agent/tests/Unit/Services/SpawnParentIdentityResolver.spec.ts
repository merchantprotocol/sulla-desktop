// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { AuthenticatedParentTaskIdentity, SpawnParentIdentityResolver } from '../../../app/ValueObjects/AuthenticatedParentTaskIdentity';

describe('SpawnParentIdentityResolver', () => {
  const resolver = new SpawnParentIdentityResolver();

  it('preserves the runtime-authenticated job, nonzero task index, and exact thread', () => {
    // risk: a reused thread is bound to an older, unrelated job or task
    expect(resolver.resolve({ subAgentDepth: 2, delegatedJobId: 'intended-parent', delegatedTaskIndex: 3, threadId: 'parent-task-thread' }))
      .toEqual(new AuthenticatedParentTaskIdentity('intended-parent', 3, 'parent-task-thread'));
  });

  it('fails closed for a delegated caller missing the exact parent identity or thread', () => {
    // risk: an invalid delegated binding falls back to a thread-only owner guess
    expect(() => resolver.resolve({ subAgentDepth: 1, threadId: 'parent-thread' })).toThrow('missing its authenticated parent');
    expect(() => resolver.resolve({ subAgentDepth: 1, delegatedJobId: 'parent', threadId: 'parent-thread' })).toThrow('incomplete authenticated parent');
    expect(() => resolver.resolve({ subAgentDepth: 1, delegatedJobId: 'parent', delegatedTaskIndex: 1 })).toThrow('missing the thread');
    expect(() => resolver.resolve({ subAgentDepth: 1, delegatedJobId: 'parent', delegatedTaskIndex: '1', threadId: 'parent-thread' })).toThrow('incomplete authenticated parent');
  });

  it('does not create identities with empty ids, invalid indexes, or blank thread ids', () => {
    // risk: malformed task identity persists a parent edge that cannot be validated after restart
    expect(() => new AuthenticatedParentTaskIdentity('', 0, 'thread')).toThrow('incomplete');
    expect(() => new AuthenticatedParentTaskIdentity('parent', -1, 'thread')).toThrow('incomplete');
    expect(() => new AuthenticatedParentTaskIdentity('parent', 1, '  ')).toThrow('incomplete');
  });
});
