// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ModelOverrideRefusal } from '../../../languagemodels/ModelOverrideRefusal';

describe('ModelOverrideRefusal', () => {
  // Story: An agent operator sees why an explicit model override was refused and knows Sulla did not silently substitute another model
  // Asked: 2026-12-14 · Source: GPT-6.3 Astra epic test brief for PR #3822
  // Catches: a refusal that hides an unknown catalog id or drops the no-fallback guarantee
  it('identifies an unknown model id and keeps the no-fallback guarantee', () => {
    const error = new ModelOverrideRefusal(
      { provider: 'codex', model: 'unknown-model' },
      new Error('codex/unknown-model is unavailable in the validated catalog'),
    );

    expect(error.message).toContain('not in the model catalog');
    expect(error.message).toContain('Refusing to run a different model');
  });

  // Story: An agent operator with an outdated provider CLI sees the required client version and where to update it
  // Asked: 2026-12-14 · Source: GPT-6.3 Astra epic test brief for PR #3822
  // Catches: a compatibility refusal that discards the actionable minimum-client reason
  it('includes the minimum client requirement and Preferences guidance for an old CLI', () => {
    const error = new ModelOverrideRefusal(
      { provider: 'codex', model: 'gpt-6.3-astra' },
      new Error('codex/gpt-6.3-astra requires client 0.177.0 or newer (installed 0.170.0)'),
    );

    expect(error.message).toContain('requires client 0.177.0 or newer (installed 0.170.0)');
    expect(error.message).toContain("Update the selected provider's CLI in Preferences → AI Models");
    expect(error.message).toContain('Refusing to run a different model');
  });
});
