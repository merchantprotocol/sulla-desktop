// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { usesContainerVaultAuthority, VaultBrokerError, configuredVaultBrokerProvider } from '@pkg/vault-broker';

import { getPendingCredential } from '../firstRun/pendingCredentials';
import { getCurrentAccessToken, isCloudSignedIn } from '../sullaCloudAuth';

import { CLOUD_API_BASE as CLOUD_ORIGIN } from './cloudEndpoints';

export { isCloudSignedIn };

function vaultMessage(error: VaultBrokerError): Error {
  if (error.code === 'vault_locked' || error.status === 423) return new Error('Waiting for the vault to be unlocked.');
  if (error.code === 'credential_field_missing' || /Sulla Cloud session is unavailable/i.test(error.message)) {
    return new Error('Sign in to Sulla Cloud again.');
  }
  if (error.status === 404 && error.code === 'not_found') return new Error('Update Sulla Vault to use Sulla Cloud features.');
  return error;
}

export async function cloudRequest(method: string, path: string, options: {
  headers?: Record<string, string>;
  body?: BodyInit | null;
  responseType?: 'json' | 'text';
  /** Account reference only: Vault resolves the Slack signing secret and injects it on its fixed registration route. */
  vaultSlackSigningSecretAccountId?: string;
  /** Account reference only: Vault resolves the Slack bot token and injects it on the same fixed registration route. */
  vaultSlackBotTokenAccountId?: string;
} = {}): Promise<Response> {
  if (!path.startsWith('/') || path.startsWith('//')) throw new Error('Sulla Cloud path must be relative');
  // First run holds the Cloud session in main-process memory until the vault
  // exists. The vault broker can only use a session stored in the vault, so
  // routing these calls through it deadlocks vault creation (it must ask Cloud
  // whether a vault already exists). Use the in-memory session directly.
  const firstRunToken = usesContainerVaultAuthority() ? getPendingCredential('sulla-cloud')?.values.access_token : undefined;
  if (!usesContainerVaultAuthority() || firstRunToken) {
    if (options.vaultSlackSigningSecretAccountId || options.vaultSlackBotTokenAccountId) {
      throw new Error('Slack credential injection requires the Vault broker');
    }
    const token = firstRunToken || await getCurrentAccessToken();
    if (!token) throw new Error('Not signed in to Sulla Cloud');
    return fetch(`${ CLOUD_ORIGIN }${ path }`, {
      method,
      headers: { ...options.headers, Authorization: `Bearer ${ token }` },
      body: options.body,
      ...(options.body instanceof ReadableStream ? { duplex: 'half' } as any : {}),
    });
  }
  const client = configuredVaultBrokerProvider.getConfiguredApprovalClient();
  if (!client) throw new Error('Desktop vault cloud service is unavailable');
  let body: unknown = options.body ?? undefined;
  let bodyEncoding: 'base64' | undefined;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const bytes = body instanceof ArrayBuffer
      ? Buffer.from(body)
      : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    body = bytes.toString('base64');
    bodyEncoding = 'base64';
  } else if (body instanceof Blob) {
    body = Buffer.from(await body.arrayBuffer()).toString('base64');
    bodyEncoding = 'base64';
  } else if (body instanceof ReadableStream) {
    const bytes = Buffer.from(await new Response(body).arrayBuffer());
    body = bytes.toString('base64');
    bodyEncoding = 'base64';
  }
  try {
    const result = await client.sullaCloudRequest({
      method, path, headers: options.headers, body, bodyEncoding,
      responseType: options.responseType ?? 'json',
      ...(options.vaultSlackSigningSecretAccountId ? { slackSigningSecretAccountId: options.vaultSlackSigningSecretAccountId } : {}),
      ...(options.vaultSlackBotTokenAccountId ? { slackBotTokenAccountId: options.vaultSlackBotTokenAccountId } : {}),
    });
    const responseBody = typeof result.body === 'string' ? result.body : JSON.stringify(result.body ?? null);
    return new Response(responseBody, { status: result.status, headers: result.headers });
  } catch (error) {
    if (error instanceof VaultBrokerError) throw vaultMessage(error);
    throw error;
  }
}
