// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import os from 'node:os';

import { ToolDeadlinePolicy } from '../../../packages/runtime-protocol/src/toolDeadlinePolicy.js';
import { RELAY_RESULT_OUTBOX_MAX_ENTRIES } from '../../../packages/relay-protocol/src/relayProtocol.js';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${ name } is required`);
  return value;
}

function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  const parsed = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${ name } must be a positive integer`);
  }
  return parsed;
}

export const DEFAULT_MAX_HUMAN_WAIT_MS = 30 * 60_000;
export const DEFAULT_MAX_HUMAN_WAIT_PER_DEVICE = 10;

export interface RelayConfig {
  port:                             number;
  replicaId:                        string;
  redisUrl:                         string;
  deviceTokenSecret:                string;
  internalToken:                    string;
  maxInFlightPerDevice:             number;
  presenceTtlSeconds:               number;
  maxDeadlineMs:                    number;
  allowLocalToolSessionForwarding?: boolean;
  maxHumanWaitMs?:                  number;
  maxHumanWaitPerDevice?:           number;
}

export function loadConfig(): Required<RelayConfig> {
  // Default to the longest deadline the shared policy hands out (git_clone, long exec)
  // so the relay never silently cuts a call below its own tool deadline.
  const maxDeadlineMs = positiveInteger('SULLA_RELAY_MAX_DEADLINE_MS', new ToolDeadlinePolicy().maxDeadlineMs);
  const defaultMaxHumanWaitMs = Math.min(maxDeadlineMs, DEFAULT_MAX_HUMAN_WAIT_MS);
  const maxHumanWaitMs = Math.min(maxDeadlineMs, positiveInteger('SULLA_RELAY_MAX_HUMAN_WAIT_MS', defaultMaxHumanWaitMs));

  return {
    port:                            positiveInteger('PORT', 8790),
    replicaId:                       process.env.SULLA_RELAY_REPLICA_ID?.trim() || `${ os.hostname() }-${ process.pid }`,
    redisUrl:                        process.env.SULLA_REDIS_URL?.trim() || 'redis://127.0.0.1:6379',
    deviceTokenSecret:               required('SULLA_RELAY_DEVICE_TOKEN_SECRET'),
    internalToken:                   required('SULLA_RELAY_INTERNAL_TOKEN'),
    maxInFlightPerDevice:            positiveInteger('SULLA_RELAY_MAX_IN_FLIGHT', RELAY_RESULT_OUTBOX_MAX_ENTRIES),
    presenceTtlSeconds:              positiveInteger('SULLA_RELAY_PRESENCE_TTL_SECONDS', 45),
    maxDeadlineMs,
    allowLocalToolSessionForwarding: process.env.SULLA_RELAY_ALLOW_LOCAL_TOOL_SESSION === '1',
    maxHumanWaitMs,
    maxHumanWaitPerDevice:           positiveInteger('SULLA_RELAY_MAX_HUMAN_WAIT_PER_DEVICE', DEFAULT_MAX_HUMAN_WAIT_PER_DEVICE),
  };
}
