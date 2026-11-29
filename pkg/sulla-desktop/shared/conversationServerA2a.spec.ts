// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { A2aBodyPolicy } from './conversationServerA2a';

describe('A2aBodyPolicy.validate', () => {
  const policy = new A2aBodyPolicy();

  it('accepts the minimum trimmed body and rejects an empty body', () => { // risk: business rule — empty A2A messages must not be sent
    expect(policy.validate('')).toEqual({ ok: false, reason: 'empty', length: 0 });
    expect(policy.validate('x')).toEqual({ ok: true, body: 'x' });
    expect(policy.validate(' x ')).toEqual({ ok: true, body: 'x' });
  });

  it('accepts the maximum body after trimming and rejects one character over', () => { // risk: business rule — message length must match Cloud limits
    const maximumBody = 'x'.repeat(4000);
    const overLimitBody = 'x'.repeat(4001);

    expect(policy.validate(maximumBody)).toEqual({ ok: true, body: maximumBody });
    expect(policy.validate(overLimitBody)).toEqual({ ok: false, reason: 'too_long', length: 4001 });
  });

  it('rejects whitespace-only input after Cloud-compatible trimming', () => { // risk: business rule — whitespace must not bypass the empty-body check
    expect(policy.validate(' \n\t ')).toEqual({ ok: false, reason: 'empty', length: 0 });
  });
});
