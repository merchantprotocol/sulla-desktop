// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { deriveCapabilitySigningKey } from '../../../packages/runtime-protocol/src/capabilityToken.js';

const configuredKey = process.env.SULLA_CAPABILITY_SIGNING_KEY ?? '';
const installationSecret = process.env.SULLA_API_TOKEN ?? '';

export const config = {
  port:                 Number(process.env.PORT ?? 3000),
  // No default: Desktop always sets it; a missing value fails validateConfig() at startup.
  databaseUrl:          process.env.SULLA_DATABASE_URL?.trim() ?? '',
  redisUrl:             process.env.SULLA_REDIS_URL ?? 'redis://redis:6379',
  signingKey:           configuredKey || (installationSecret ? deriveCapabilitySigningKey(installationSecret) : ''),
  desktopExecutorUrl:   process.env.SULLA_DESKTOP_EXECUTOR_URL ?? '',
  desktopExecutorToken: process.env.SULLA_DESKTOP_EXECUTOR_TOKEN ?? '',
  relayUrl:              process.env.SULLA_RELAY_URL ?? '',
  relayToken:            process.env.SULLA_RELAY_TOKEN ?? '',
  relayDeviceId:         process.env.SULLA_RELAY_DEVICE_ID ?? '',
  relayLocalMode:        process.env.SULLA_RELAY_LOCAL_MODE === '1',
  requestTimeoutMs:     Math.max(100, Number(process.env.SULLA_TOOL_TIMEOUT_MS ?? 30_000)),
};

export function validateConfig(): void {
  if (!config.databaseUrl) throw new Error('SULLA_DATABASE_URL is required');
  if (Buffer.byteLength(config.signingKey) < 32) throw new Error('SULLA_CAPABILITY_SIGNING_KEY or SULLA_API_TOKEN is required');
  if (Boolean(config.relayUrl) !== Boolean(config.relayToken)) throw new Error('SULLA_RELAY_URL and SULLA_RELAY_TOKEN must be configured together');
  if (Boolean(config.desktopExecutorUrl) !== Boolean(config.desktopExecutorToken)) throw new Error('SULLA_DESKTOP_EXECUTOR_URL and SULLA_DESKTOP_EXECUTOR_TOKEN must be configured together');
}
