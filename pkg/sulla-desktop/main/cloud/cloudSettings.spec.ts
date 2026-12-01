// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { isProtectedSetting } from './cloudSettings';

describe('Cloud protected settings', () => {
  it('keeps the A2A wake preference human-controlled', () => { // risk: user control; an agent influenced by an inbound message must not turn off the wake assertion
    expect(isProtectedSetting('cloudA2aKeepAwakeWhileListening')).toBe(true);
  });
});
