// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** The loopback link other features build on (Epic A contract). */
import { describe, expect, it } from 'vitest';

import { LoopbackMacLink } from '@pkg/main/macLink/LoopbackMacLink';

import { settle, until } from './MacLinkTestKit';

describe('Mac-to-Mac loopback link', () => {
  // Story 3: Every message sent is handled once, in the order sent, even when many are sent at once
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC5 (regression fixed in #4875)
  // Catches: envelopes arriving while an earlier one is being handled getting stranded
  it('handles 10 concurrent urgent sends in order with none left behind', async() => {
    const mac = new LoopbackMacLink('mac');
    const imac = new LoopbackMacLink('imac');
    LoopbackMacLink.connect(mac, imac);
    const got: string[] = [];
    imac.handle('chat', async envelope => {
      await settle(2);
      got.push(envelope.id);
    });
    const ids = Array.from({ length: 10 }, (_, i) => `m${ i }`);

    await Promise.all(ids.map(id => mac.send('imac', 'chat', 'm', {}, { id, urgent: true })));
    await until(() => got.length >= 10);

    expect(got).toEqual(ids);
    expect(await imac.pending('mac')).toBe(0);
  });
});
