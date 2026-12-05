// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface RequestIdentity {
  kind:           'owner' | 'runner';
  issuer:         string;
  subject:        string;
  authorityId:    string | null;
  organizationId: string | null;
  roles:          string[];
  groups:         string[];
  executionId?:   string;
  allowedTools?:  string[];
}

export function identityParams(identity: RequestIdentity): [string, string, string | null, string | null] {
  return [identity.issuer, identity.subject, identity.authorityId, identity.organizationId];
}

export const identitySql = `owner_issuer=$1 AND owner_subject=$2
  AND authority_id IS NOT DISTINCT FROM $3::uuid
  AND organization_id IS NOT DISTINCT FROM $4::uuid`;
