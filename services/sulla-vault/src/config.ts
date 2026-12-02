// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The Desktop vault runs only in local desktop mode. Hosted server mode
 * (Accounts-backed identity, org console, bootstrap CLI, browser sync origin)
 * lives in merchantprotocol/sulla-server; this image refuses to start as a server.
 */
export type VaultMode = 'desktop';

export interface VaultConfig {
  mode:                        VaultMode;
  port:                        number;
  databaseUrl:                 string;
  databasePoolMax?:            number;
  databaseAcquireTimeoutMs?:   number;
  credentialReadCacheEnabled?: boolean;
  adminDatabaseUrl?:           string;
  desktopLoginHash?:           string;
  desktopPublicKey?:           string;
  desktopEncryptedPrivateKey?: unknown;
  desktopEncryptedUserKey?:    unknown;
  desktopKdf?:                 unknown;
  extensionOrigins:            string[];
  brokerServiceId?:            string;
  brokerServiceToken?:         string;
  filesServiceId?:             string;
  filesServiceToken?:          string;
  filesApiUrl?:                string;
  auditSpoolDir?:              string;
  bootstrapServiceId?:         string;
  bootstrapServiceToken?:      string;
  approvalServiceId?:          string;
  approvalServiceToken?:       string;
  controlServiceId?:           string;
  controlServiceToken?:        string;
  humanUiOrigin?:               string;
  legacyDatabaseUrl?:           string;
  tlsCertificatePath?:          string;
  tlsPrivateKeyPath?:           string;
  profileProvisioningEnabled?:  boolean;
  /** Optional broker-memory budget; defaults to 75% of the cgroup limit (768 MiB fallback). */
  brokerMemoryBudgetBytes?:    number;
  /** Shed new broker calls when sampled event-loop p99 delay exceeds this threshold. */
  brokerEventLoopLagThresholdMs?: number;
  /** Maximum JSON request envelope size. Raw execute-stream payloads use the operation stream cap. */
  maxRequestBodyBytes?:        number;
}

function jsonEnvironment(name: string): unknown | undefined {
  const value = process.env[name];
  return value ? JSON.parse(value) : undefined;
}

export function loadConfig(): VaultConfig {
  const mode = process.env.SULLA_VAULT_MODE?.trim() || 'desktop';
  if (mode !== 'desktop') {
    throw new Error('SULLA_VAULT_MODE must be desktop; Sulla Server runs its own vault service');
  }
  const databaseUrl = process.env.SULLA_VAULT_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('SULLA_VAULT_DATABASE_URL is required');
  }
  const poolMaxText = process.env.SULLA_VAULT_DATABASE_POOL_MAX?.trim();
  const databasePoolMax = poolMaxText ? Number(poolMaxText) : 15;
  if (!Number.isSafeInteger(databasePoolMax) || databasePoolMax < 1 || databasePoolMax > 50) {
    throw new Error('SULLA_VAULT_DATABASE_POOL_MAX must be an integer from 1 to 50');
  }
  const acquireTimeoutText = process.env.SULLA_VAULT_DATABASE_ACQUIRE_TIMEOUT_MS?.trim();
  const databaseAcquireTimeoutMs = acquireTimeoutText ? Number(acquireTimeoutText) : 10_000;
  if (!Number.isSafeInteger(databaseAcquireTimeoutMs) || databaseAcquireTimeoutMs < 100 || databaseAcquireTimeoutMs > 60_000) {
    throw new Error('SULLA_VAULT_DATABASE_ACQUIRE_TIMEOUT_MS must be an integer from 100 to 60000');
  }
  const cacheEnabledText = process.env.SULLA_VAULT_CREDENTIAL_CACHE_ENABLED?.trim().toLowerCase();
  if (cacheEnabledText && !['true', 'false', '1', '0'].includes(cacheEnabledText)) {
    throw new Error('SULLA_VAULT_CREDENTIAL_CACHE_ENABLED must be true, false, 1, or 0');
  }
  const credentialReadCacheEnabled = cacheEnabledText !== 'false' && cacheEnabledText !== '0';
  const port = Number(process.env.SULLA_VAULT_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SULLA_VAULT_PORT must be an integer between 1 and 65535');
  }
  const configuredMemoryBudget = Number(process.env.SULLA_VAULT_MEMORY_BUDGET_BYTES);
  const configuredEventLoopLagThreshold = Number(process.env.SULLA_VAULT_EVENT_LOOP_LAG_THRESHOLD_MS);
  const configuredMaxBodyBytes = Number(process.env.SULLA_VAULT_MAX_BODY_BYTES);
  return {
    mode,
    port,
    databaseUrl,
    databasePoolMax,
    databaseAcquireTimeoutMs,
    credentialReadCacheEnabled,
    adminDatabaseUrl:           process.env.SULLA_VAULT_ADMIN_DATABASE_URL,
    desktopLoginHash:           process.env.SULLA_VAULT_DESKTOP_LOGIN_HASH,
    desktopPublicKey:           process.env.SULLA_VAULT_DESKTOP_PUBLIC_KEY,
    desktopEncryptedPrivateKey: jsonEnvironment('SULLA_VAULT_DESKTOP_ENCRYPTED_PRIVATE_KEY'),
    desktopEncryptedUserKey:    jsonEnvironment('SULLA_VAULT_DESKTOP_ENCRYPTED_USER_KEY'),
    desktopKdf:                 jsonEnvironment('SULLA_VAULT_DESKTOP_KDF'),
    extensionOrigins:           (process.env.SULLA_VAULT_EXTENSION_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean),
    brokerServiceId:            process.env.SULLA_VAULT_BROKER_SERVICE_ID ?? 'sulla-tools',
    brokerServiceToken:         process.env.SULLA_VAULT_BROKER_TOKEN,
    filesServiceId:             process.env.SULLA_VAULT_FILES_SERVICE_ID ?? 'sulla-files',
    filesServiceToken:          process.env.SULLA_VAULT_FILES_TOKEN,
    filesApiUrl:                process.env.SULLA_FILES_API_URL ?? 'https://sulla_files:8792',
    auditSpoolDir:              process.env.SULLA_VAULT_AUDIT_SPOOL_DIR ?? '/var/lib/sulla-vault',
    bootstrapServiceId:         process.env.SULLA_VAULT_BOOTSTRAP_SERVICE_ID ?? 'sulla-desktop-bootstrap',
    bootstrapServiceToken:      process.env.SULLA_VAULT_BOOTSTRAP_TOKEN,
    approvalServiceId:          process.env.SULLA_VAULT_APPROVAL_SERVICE_ID ?? 'sulla-desktop-approval',
    approvalServiceToken:       process.env.SULLA_VAULT_APPROVAL_TOKEN,
    controlServiceId:           process.env.SULLA_VAULT_DESKTOP_CONTROL_SERVICE_ID ?? 'sulla-desktop-control',
    controlServiceToken:        process.env.SULLA_VAULT_DESKTOP_CONTROL_TOKEN,
    humanUiOrigin:              process.env.SULLA_VAULT_HUMAN_UI_ORIGIN ?? `https://127.0.0.1:${ process.env.SULLA_VAULT_PUBLISHED_PORT ?? '30135' }`,
    legacyDatabaseUrl:          process.env.SULLA_VAULT_LEGACY_DATABASE_URL,
    tlsCertificatePath:         process.env.SULLA_VAULT_TLS_CERTIFICATE_PATH,
    tlsPrivateKeyPath:          process.env.SULLA_VAULT_TLS_PRIVATE_KEY_PATH,
    // Explicitly dark by default; account/profile routing remains on the legacy single DB.
    profileProvisioningEnabled: process.env.SULLA_VAULT_PROFILE_PROVISIONING === 'enabled',
    brokerMemoryBudgetBytes:    Number.isSafeInteger(configuredMemoryBudget) && configuredMemoryBudget > 0 ? configuredMemoryBudget : undefined,
    brokerEventLoopLagThresholdMs: Number.isSafeInteger(configuredEventLoopLagThreshold) && configuredEventLoopLagThreshold > 0
      ? configuredEventLoopLagThreshold : undefined,
    maxRequestBodyBytes:        Number.isSafeInteger(configuredMaxBodyBytes) && configuredMaxBodyBytes > 0 ? configuredMaxBodyBytes : undefined,
  };
}
