// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { InProcessWorkflowAdmission } from '@pkg/agent/services/InProcessWorkflowAdmission';

// Story: Jonathon's top-level in-process workflow starts wait rather than fail when the sole machine slot is occupied
// Asked: 2026-12-10 · Source: epic brief W6
// Catches: a temporarily full machine rejecting/dropping a start instead of admitting it after capacity frees
it('waits until a machine slot frees and then proceeds', async() => {
  const sleep = vi.fn(async() => {});
  const admission = new InProcessWorkflowAdmission({ now: () => new Date(0), sleep }, 1000);
  const tryAdmit = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await expect(admission.waitForSlot(tryAdmit)).resolves.toBeUndefined();
  expect(tryAdmit).toHaveBeenCalledTimes(3);
  expect(sleep).toHaveBeenCalledTimes(2);
});
