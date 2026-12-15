// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import { FilesGuestMountReadinessProbe } from '../../../../../../services/sulla-workflows/src/FilesGuestMountReadinessProbe.js';

describe('FilesGuestMountReadinessProbe', () => {
  // Story: Jonathon's scheduled workflow manager waits for the dedicated Files adapter health instead of trusting its own stale mount namespace
  // Asked: 2026-12-15 · Source: corrected scheduled Files readiness brief for PR #3844
  // Catches: manager-local mount state admitting a fire while the adapter that supplies Files is stopped or unhealthy
  it('uses the dedicated Files adapter running and health state', async () => {
    const inspectedContainers: string[] = [];
    const docker = {
      inspect: vi.fn(async (containerName: string) => {
        inspectedContainers.push(containerName);
        if (containerName === 'sulla_files_fuse') {
          return { State: { Running: true, Health: { Status: 'healthy' } } };
        }
        return { State: { Running: true, Health: { Status: 'healthy' } } };
      }),
    };

    await expect(new FilesGuestMountReadinessProbe(docker).isReady()).resolves.toBe(true);
    expect(inspectedContainers).toEqual(['sulla_files_fuse']);
  });

  // Story: Jonathon's scheduled workflow manager leaves fires unclaimed until the dedicated Files adapter is both running and healthy
  // Asked: 2026-12-15 · Source: corrected scheduled Files readiness brief for PR #3844
  // Catches: a stopped, starting, or failed adapter being treated as ready
  it.each([
    [{ Running: false, Health: { Status: 'healthy' } }],
    [{ Running: true, Health: { Status: 'starting' } }],
    [{ Running: true, Health: { Status: 'unhealthy' } }],
  ])('rejects adapter state %o', async (State) => {
    const docker = { inspect: vi.fn(async () => ({ State })) };

    await expect(new FilesGuestMountReadinessProbe(docker).isReady()).resolves.toBe(false);
  });
});
