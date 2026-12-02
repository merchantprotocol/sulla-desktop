// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { readFile } from 'node:fs/promises';

export const REQUIRED_VAULT_MEMORY_BYTES = 768 * 1024 * 1024;
export const REQUIRED_VAULT_NODE_OPTIONS = '--max-old-space-size=256 --max-semi-space-size=2 --import=/opt/loadtest/TestOnlyEgressPreload.mjs';
export const REQUIRED_VAULT_UV_THREADPOOL_SIZE = '16';
const REQUIRED_IMAGE = /^ghcr\.io\/merchantprotocol\/sulla-vault:(?:sha-[0-9a-f]{40})$|^ghcr\.io\/merchantprotocol\/sulla-vault@sha256:[0-9a-f]{64}$/;
const FULL_SHA = /^[0-9a-f]{40}$/;

/** Runtime gate shared by the host runner and the mounted, test-only image launcher. */
export class VaultImagePreflight {
  static validateArtifact({ imageRef, expectedCommitSha, bakedCommitSha }) {
    if (!REQUIRED_IMAGE.test(imageRef ?? '')) throw new Error('Part 2 refused: --image must be a pinned Vault SHA tag or immutable digest');
    if (!FULL_SHA.test(expectedCommitSha ?? '') || bakedCommitSha !== expectedCommitSha) {
      throw new Error('T1 refused: baked vault commit does not match the expected CI artifact commit');
    }
    return { imageRef, expectedCommitSha };
  }

  static validateRuntime({ nodeVersion, nodeOptions, uvThreadpoolSize, cgroupMemoryLimitBytes }) {
    if (!/^v24\./.test(nodeVersion ?? '') || nodeOptions !== REQUIRED_VAULT_NODE_OPTIONS ||
      String(uvThreadpoolSize) !== REQUIRED_VAULT_UV_THREADPOOL_SIZE ||
      cgroupMemoryLimitBytes !== REQUIRED_VAULT_MEMORY_BYTES) {
      throw new Error('T1 refused: test vault Node runtime, flags, threadpool, or enforced 768 MiB cgroup does not match production');
    }
    return {
      nodeVersion,
      nodeOptions,
      uvThreadpoolSize: Number(uvThreadpoolSize),
      cgroupMemoryLimitBytes,
    };
  }

  static validateNamespace(agentNamespace, probeNamespace) {
    if (!/^net:\[[0-9]+]$/.test(agentNamespace ?? '') || probeNamespace !== agentNamespace) {
      throw new Error('T1 refused: test containers do not share the expected Sulla agent network namespace');
    }
    return agentNamespace;
  }

  static validateSyntheticOrigin(rawOrigin) {
    let origin;
    try { origin = new URL(rawOrigin); } catch { throw new Error('T1 refused: synthetic upstream origin is invalid'); }
    if (origin.protocol !== 'https:' || origin.hostname !== 'api.openai.com' || !/^[1-9][0-9]{0,4}$/.test(origin.port) ||
      Number(origin.port) > 65_535 || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      origin.origin !== rawOrigin) {
      throw new Error('T1 refused: only the generated exact-origin synthetic HTTPS endpoint is allowed');
    }
    return origin.origin;
  }

  static validateSyntheticDatabaseUrl(rawUrl) {
    let database;
    try { database = new URL(rawUrl); } catch { throw new Error('T1 refused: PostgreSQL URL is invalid'); }
    if (!['postgres:', 'postgresql:'].includes(database.protocol) || database.hostname !== '127.0.0.1' || database.port !== '55432' ||
      database.username !== 'loadtest' || database.pathname !== '/vault_test' || !database.password || database.search || database.hash) {
      throw new Error('Part 2 refused: test vault database must be the fresh loopback-only synthetic PostgreSQL instance');
    }
    return true;
  }

  static validateSyntheticIdentities(identities) {
    const values = Object.values(identities ?? {});
    if (values.length !== 5 || values.some(value => typeof value !== 'string' || Buffer.byteLength(value) < 32) || new Set(values).size !== values.length) {
      throw new Error('T1 refused: synthetic service identities are missing, short, or reused');
    }
    return true;
  }

  static validateFreshPostgresTableCount(tableCount) {
    if (tableCount !== 0) throw new Error('T1 refused: synthetic PostgreSQL was not empty before vault migrations');
    return true;
  }

  static async readCgroupMemoryLimitBytes() {
    const candidates = ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes'];
    for (const path of candidates) {
      try {
        const value = (await readFile(path, 'utf8')).trim();
        if (!/^\d+$/.test(value)) throw new Error('T1 refused: cgroup memory limit is not finite');
        const limit = Number(value);
        if (!Number.isSafeInteger(limit)) throw new Error('T1 refused: cgroup memory limit is not finite');
        return limit;
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
    }
    throw new Error('T1 refused: cgroup memory limit is unavailable');
  }
}
