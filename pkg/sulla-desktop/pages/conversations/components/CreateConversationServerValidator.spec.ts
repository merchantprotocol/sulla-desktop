// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { CreateConversationServerValidator } from './CreateConversationServerValidator';

const organizations = [{ orgId: 'org-live', name: 'Real org' }];
/** A public draft that may be listed: description and category filled in. */
const listed = (overrides: Record<string, unknown> = {}) => ({
  name: 'Recipes', visibility: 'public', orgId: '', description: 'Swap recipes', category: 'automation', discoverability: 'listed', agentPosting: 'mention', a2aChannel: true, ...overrides,
});

describe('CreateConversationServerValidator', () => {
  it('trims names and rejects empty, whitespace-only, and names over Cloud\'s 80-character limit', () => {
    // risk: data integrity; Desktop must not accept names Cloud refuses (it used to allow 100)
    const validator = new CreateConversationServerValidator();
    expect(validator.validate(listed({ name: '' }), organizations)).toMatchObject({ valid: false, field: 'name' });
    expect(validator.validate(listed({ name: '   ' }), organizations)).toMatchObject({ valid: false, field: 'name' });
    expect(validator.validate(listed({ name: 'x'.repeat(81) }), organizations)).toMatchObject({ valid: false, field: 'name' });
    expect(validator.validate(listed({ name: 'x'.repeat(80) }), organizations)).toMatchObject({ valid: true });
    expect(validator.validate(listed({ name: '  Team  ' }), organizations)).toMatchObject({ valid: true, request: { name: 'Team', visibility: 'public' } });
  });

  it('requires a description and a category before a public server is listed, but not for invite-only', () => {
    // risk: data accuracy; Cloud refuses to list a server without them, so the form must stop the submit first
    const validator = new CreateConversationServerValidator();
    expect(validator.validate(listed({ description: '  ' }), organizations)).toMatchObject({ valid: false, field: 'description' });
    expect(validator.validate(listed({ category: '' }), organizations)).toMatchObject({ valid: false, field: 'category' });
    expect(validator.validate(listed({ category: 'local' }), organizations)).toMatchObject({ valid: false, field: 'category' });
    expect(validator.validate(listed({ discoverability: 'invite_only', description: '', category: '' }), organizations)).toMatchObject({
      valid: true, request: { discovery: 'invite_only', description: '', category: null },
    });
  });

  it('limits descriptions to 280 characters counted as code points, so emoji are not double-counted', () => {
    // risk: data integrity; the counter and validator must match Cloud's code-point limit exactly
    const validator = new CreateConversationServerValidator();
    expect(validator.validate(listed({ description: '🥘'.repeat(280) }), organizations)).toMatchObject({ valid: true });
    expect(validator.validate(listed({ description: '🥘'.repeat(281) }), organizations)).toMatchObject({ valid: false, field: 'description' });
  });

  it('maps every public choice into the request and keeps org requests to name and org only', () => {
    // risk: data accuracy and tenant isolation; the request must equal the chosen values, and org creates carry no profile
    const validator = new CreateConversationServerValidator();
    expect(validator.validate(listed({ agentPosting: 'free', a2aChannel: false, category: 'small_business' }), organizations)).toEqual({
      valid: true,
      request: { name: 'Recipes', visibility: 'public', description: 'Swap recipes', category: 'small_business', discovery: 'listed', agentPolicy: 'free', a2aEnabled: false },
    });
    expect(validator.validate(listed({ visibility: 'organization', orgId: 'org-live', agentPosting: 'free' }), organizations)).toEqual({
      valid: true, request: { name: 'Recipes', visibility: 'organization', orgId: 'org-live' },
    });
    expect(validator.validate(listed({ visibility: 'organization', orgId: 'other-org' }), organizations)).toMatchObject({ valid: false, field: 'organization' });
    expect(validator.validate(listed({ visibility: 'organization', orgId: '' }), organizations)).toMatchObject({ valid: false, field: 'organization' });
  });

  it('emits one create request when confirm is triggered repeatedly before the dialog closes', () => {
    // risk: duplicate creation; a rapid double click must create exactly one server
    const validator = new CreateConversationServerValidator();
    const create = vi.fn();

    validator.submit(listed(), organizations, create);
    validator.submit(listed(), organizations, create);

    expect(create).toHaveBeenCalledTimes(1);
    expect(validator.isSubmitting).toBe(true);
  });

  it('does not hold the confirm after a validation failure, and allows one retry after a failed request', () => {
    // risk: duplicate creation and stuck dialog; invalid confirms must not block, failed creates retry exactly once
    const validator = new CreateConversationServerValidator();
    const create = vi.fn();
    const org = { name: 'Ops', visibility: 'organization', orgId: 'org-live' };

    expect(validator.submit(listed({ category: '' }), organizations, create)).toMatchObject({ valid: false, field: 'category' });
    validator.submit(org, organizations, create);
    validator.observeRequest({ busy: true });
    validator.observeRequest({ busy: false, error: 'Sulla Cloud is unreachable.' });
    validator.submit(org, organizations, create);
    validator.submit(org, organizations, create);

    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith({ name: 'Ops', visibility: 'organization', orgId: 'org-live' });
  });
});
