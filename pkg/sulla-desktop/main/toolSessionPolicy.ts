// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentAwarenessPolicy } from '@pkg/agent/services/AgentAwarenessPolicy';

/**
 * Which Sulla tools a session-bound CLI call may run from its effective
 * allowlist. Graph allowlists treat `exec` as the full CLI catalog; custom
 * definition limits are applied as exact names by the container policy.
 */

export function sessionAllowsTool(
  allowed: unknown,
  toolName: string,
  metadata: unknown,
  awarenessPolicy: AgentAwarenessPolicy,
  execGrantsCatalog = true,
): boolean {
  if (!awarenessPolicy.allowsTool(metadata, toolName)) return false;
  if (!Array.isArray(allowed) || allowed.length === 0) return true;
  if (allowed.includes(toolName)) return true;

  return execGrantsCatalog && allowed.includes('exec');
}

/** Installation token or a currently-live graph-bound container token. */
export function apiRequestTokenIsValid(
  token: string | undefined,
  installationToken: string | null,
  hasScopedSession: (token: string) => boolean,
  requestPath = '/v1/tools/internal',
): boolean {
  if (!token) return false;
  if (token === installationToken) return true;
  const toolCatalogRoute = requestPath.startsWith('/v1/tools/') || requestPath.startsWith('/v1/proxy/');
  return toolCatalogRoute && hasScopedSession(token);
}
