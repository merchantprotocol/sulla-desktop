// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';


export interface CapabilityClaims { sub: string; org_id?: string; group_ids?: string[]; agent_id?: string; job_id?: string; thread_id?: string; device_id?: string; collection_id?: string; scopes: string[]; exp: number; iat?: number; aud: string; v: number; lifecycle?: string }
export interface FilesIdentity { userId: string; deviceId: string; kind: 'capability'; scopes?:string[]; orgId?: string; groupIds?: string[]; agentId?: string; jobId?: string; threadId?: string; collectionId?: string }
const encode = (value:Buffer | string) => Buffer.from(value).toString('base64url');
export function deriveCapabilitySigningKey(secret:string | Buffer):Buffer { return crypto.createHmac('sha256', secret).update('sulla-tools-capability-v1').digest() }
export function issueCapabilityToken(input:{ sub: string; org_id?: string; group_ids?: string[]; agent_id?: string; job_id?: string; thread_id?: string; device_id?: string; collection_id?: string; scopes: string[] }, key:string | Buffer):string {
  const now = Math.floor(Date.now() / 1_000);
  const header = encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = encode(JSON.stringify({ ...input, v: 1, iss: 'sulla-files', aud: 'sulla-tools', iat: now - 300, exp: now + 300, jti: crypto.randomUUID() }));
  const signature = crypto.createHmac('sha256', key).update(`${ header }.${ payload }`).digest('base64url');

  return `${ header }.${ payload }.${ signature }`;
}
export function verifyCapabilityToken(token:string | undefined, key:string | Buffer, nowSeconds = Math.floor(Date.now() / 1_000), toleranceSeconds = 300):CapabilityClaims {
  if (!token) throw new Error('Missing capability token');
  const [header, payload, signature, extra] = token.split('.');
  if (!header || !payload || !signature || extra) throw new Error('Malformed capability token');
  const expected = crypto.createHmac('sha256', key).update(`${ header }.${ payload }`).digest();
  const actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) throw new Error('Invalid capability signature');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as CapabilityClaims;
  if (!Number.isFinite(toleranceSeconds) || toleranceSeconds < 0 || toleranceSeconds > 300) throw new RangeError('clock tolerance must be between 0 and 300 seconds');
  if (claims.v !== 1 || claims.aud !== 'sulla-tools' || !Number.isFinite(claims.exp) || !claims.sub) throw new Error('Invalid capability claims');
  // The runtime VM can resume with its guest wall clock ahead of the host
  // that issued this capability. Bound expiry grace to the same 5-minute
  // skew window used for future iat; signed exp remains authoritative beyond
  // that window (and Files capabilities themselves live for only five minutes).
  if (claims.exp + toleranceSeconds < nowSeconds) {
    const reason = `Capability expired ${Math.ceil(nowSeconds - claims.exp)}s ago; clock skew exceeds ${toleranceSeconds}s tolerance`;
    console.warn(`[auth] Files capability rejected: ${reason}`);
    throw new Error(reason);
  }
  if (Number.isFinite(claims.iat) && claims.iat! - toleranceSeconds > nowSeconds) {
    const reason = `Capability issued ${Math.ceil(claims.iat! - nowSeconds)}s in the future; clock skew exceeds ${toleranceSeconds}s tolerance`;
    console.warn(`[auth] Files capability rejected: ${reason}`);
    throw new Error(reason);
  }
  // Agent-container lifecycle tokens are only for sulla-tools, which checks their
  // liveness online. Containers never call Files with them; refuse them outright.
  if (claims.lifecycle !== undefined) throw new Error('Agent container lifecycle capabilities are not accepted by Files');
  if (!claims.scopes?.some(scope => scope === '*' || scope === 'files/*' || scope === 'files/fuse')) throw new Error('Capability does not allow files');
  return claims;
}

export function verifyFilesIdentity(token:string | undefined, capabilityKey:string | Buffer):FilesIdentity {
  const claims = verifyCapabilityToken(token, capabilityKey);
  return { userId: claims.sub, deviceId: claims.device_id ?? '', kind: 'capability', scopes: claims.scopes, orgId: claims.org_id, groupIds: claims.group_ids, agentId: claims.agent_id, jobId: claims.job_id, threadId: claims.thread_id, collectionId: claims.collection_id };
}
