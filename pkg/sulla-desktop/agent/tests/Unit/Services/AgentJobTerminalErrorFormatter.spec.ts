// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { AgentJobTerminalErrorFormatter } from '../../../app/Services/AgentJobTerminalErrorFormatter';

describe('AgentJobTerminalErrorFormatter', () => {
  it('preserves the thrown error class in the durable terminal output', () => {
    // risk: failed manager jobs lose their actionable terminal error class and are recorded as generic/other
    const terminal = new AgentJobTerminalErrorFormatter().describe(new TypeError('wake handler returned an invalid state'));

    expect(terminal).toEqual({ errorClass: 'TypeError', output: 'TypeError: wake handler returned an invalid state' });
  });

  it('keeps non-Error throws identifiable without inventing a JavaScript Error class', () => {
    // risk: non-Error throws become unreadable or lose the original failure value
    expect(new AgentJobTerminalErrorFormatter().describe('database unavailable'))
      .toEqual({ errorClass: 'string', output: 'string: database unavailable' });
  });
});
