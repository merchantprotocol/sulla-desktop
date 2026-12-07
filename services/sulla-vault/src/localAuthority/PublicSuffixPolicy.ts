// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { getDomain } from 'tldts';

/**
 * Shared-hosting namespaces where separate customers get sibling subdomains but
 * which the pinned PSL snapshot does not (or not reliably) list as private
 * suffixes. They supplement the PSL; they never widen it.
 */
const EXTRA_TENANT_SUFFIXES: readonly string[] = [
  'blogspot.com', 'github.io', 'gitlab.io', 'bitbucket.io', 'vercel.app', 'netlify.app',
  'herokuapp.com', 'pages.dev', 'workers.dev', 'web.app', 'firebaseapp.com', 'appspot.com',
  'azurewebsites.net', 'cloudfront.net', 'onrender.com', 'fly.dev', 'ngrok.io', 'ngrok-free.app',
  'repl.co', 'glitch.me', 's3.amazonaws.com', 'storage.googleapis.com', 'readthedocs.io',
  'pythonanywhere.com', 'railway.app', 'surge.sh', 'vercel.sh', 'now.sh',
];

/** Treat private hosting boundaries the same as ICANN public suffixes. */
export class PublicSuffixPolicy {
  constructor(private readonly extraTenantSuffixes: readonly string[] = EXTRA_TENANT_SUFFIXES) {}

  registrableDomain(host: string): string | null {
    const extra = this.extraTenantSuffixes
      .filter(suffix => host === suffix || host.endsWith(`.${ suffix }`))
      .sort((a, b) => b.length - a.length)[0];
    if (extra) {
      if (host === extra) return null;
      const tenant = host.slice(0, -extra.length - 1).split('.').pop();
      return tenant ? `${ tenant }.${ extra }` : null;
    }
    const domain = getDomain(host, { allowPrivateDomains: true });
    return domain && (host === domain || host.endsWith(`.${ domain }`)) ? domain : null;
  }
}
