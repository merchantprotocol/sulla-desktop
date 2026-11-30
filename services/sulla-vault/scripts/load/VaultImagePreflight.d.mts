// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export declare const REQUIRED_VAULT_MEMORY_BYTES: number;
export declare const REQUIRED_VAULT_NODE_OPTIONS: string;
export declare const REQUIRED_VAULT_UV_THREADPOOL_SIZE: string;

export declare class VaultImagePreflight {
  static validateArtifact(input: { imageRef: string; expectedCommitSha: string; bakedCommitSha: string }): { imageRef: string; expectedCommitSha: string };
  static validateRuntime(input: { nodeVersion: string; nodeOptions: string; uvThreadpoolSize: string | number; cgroupMemoryLimitBytes: number }): {
    nodeVersion: string;
    nodeOptions: string;
    uvThreadpoolSize: number;
    cgroupMemoryLimitBytes: number;
  };
  static validateNamespace(agentNamespace: string, probeNamespace: string): string;
  static validateSyntheticOrigin(rawOrigin: string): string;
  static validateSyntheticDatabaseUrl(rawUrl: string): true;
  static validateSyntheticIdentities(identities: Record<string, string>): true;
  static validateFreshPostgresTableCount(tableCount: number): true;
  static readCgroupMemoryLimitBytes(): Promise<number>;
}
