// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { CreateConversationServerValidator } from './CreateConversationServerValidator';

const organizations = [{ orgId: 'org-live', name: 'Real org' }];

describe('CreateConversationServerValidator', () => {
  it('trims names and rejects empty, whitespace-only, and overlong values', () => {
    // risk: data integrity; server names must satisfy the same 1–100 trimmed-character contract as IPC
    const validator = new CreateConversationServerValidator();
    expect(validator.validate({ name: '', visibility: 'public', orgId: '' }, organizations)).toMatchObject({ valid: false, field: 'name' });
    expect(validator.validate({ name: '   ', visibility: 'public', orgId: '' }, organizations)).toMatchObject({ valid: false, field: 'name' });
    expect(validator.validate({ name: 'x'.repeat(101), visibility: 'public', orgId: '' }, organizations)).toMatchObject({ valid: false, field: 'name' });
    expect(validator.validate({ name: '  Team  ', visibility: 'public', orgId: '' }, organizations)).toMatchObject({ valid: true, request: { name: 'Team', visibility: 'public' } });
  });

  it('accepts emoji names within the server name limit', () => {
    // risk: data integrity; Unicode emoji must not be rejected by ASCII-only validation
    const result = new CreateConversationServerValidator().validate({ name: 'Recipes 🥘', visibility: 'public', orgId: 'ignored' }, []);
    expect(result).toMatchObject({ valid: true, request: { name: 'Recipes 🥘', visibility: 'public' } });
  });

  it('keeps public and organization visibility requests distinct and restricts org ids to the supplied member list', () => {
    // risk: permissions; organization creation must not leak an arbitrary org id or attach an org to public visibility
    const validator = new CreateConversationServerValidator();
    expect(validator.validate({ name: 'Public', visibility: 'public', orgId: 'org-live' }, organizations)).toMatchObject({
      valid: true,
      request: { name: 'Public', visibility: 'public' },
    });
    expect(validator.validate({ name: 'Ops', visibility: 'organization', orgId: '' }, organizations)).toMatchObject({ valid: false, field: 'organization' });
    expect(validator.validate({ name: 'Ops', visibility: 'organization', orgId: 'other-org' }, organizations)).toMatchObject({ valid: false, field: 'organization' });
    expect(validator.validate({ name: 'Ops', visibility: 'organization', orgId: 'org-live' }, organizations)).toMatchObject({
      valid: true,
      request: { name: 'Ops', visibility: 'organization', orgId: 'org-live' },
    });
  });

  it('emits one create request when confirm is triggered repeatedly before the dialog closes', () => {
    // risk: duplicate creation; a rapid double click must create exactly one server
    const validator = new CreateConversationServerValidator();
    const create = vi.fn();
    const draft = { name: 'One server', visibility: 'public', orgId: '' };

    validator.submit(draft, organizations, create);
    validator.submit(draft, organizations, create);

    expect(create).toHaveBeenCalledTimes(1);
    expect(validator.isSubmitting).toBe(true);
  });

  it('does not hold the confirm after a validation failure, and allows one retry after a failed request', () => {
    // risk: duplicate creation and stuck dialog; invalid confirms must not block, failed creates retry exactly once
    const validator = new CreateConversationServerValidator();
    const create = vi.fn();

    expect(validator.submit({ name: ' ', visibility: 'public', orgId: '' }, organizations, create)).toMatchObject({ valid: false, field: 'name' });
    validator.submit({ name: 'Ops', visibility: 'organization', orgId: 'org-live' }, organizations, create);
    validator.observeRequest({ busy: true });
    validator.observeRequest({ busy: false, error: 'Sulla Cloud is unreachable.' });
    validator.submit({ name: 'Ops', visibility: 'organization', orgId: 'org-live' }, organizations, create);
    validator.submit({ name: 'Ops', visibility: 'organization', orgId: 'org-live' }, organizations, create);

    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith({ name: 'Ops', visibility: 'organization', orgId: 'org-live' });
  });
});
