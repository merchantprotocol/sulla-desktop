// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Node module-resolution hooks so the acceptance harness can import the real
// TypeScript sources (`@pkg/*` alias, extensionless relative imports) with
// plain Node and `--experimental-transform-types`: no tsx, no install, so it
// runs inside the Sulla VM. Registered by `register.mjs`.
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

class TsSourceResolver {
  constructor(repositoryRoot) {
    this.packageRoot = path.join(repositoryRoot, 'pkg', 'sulla-desktop');
  }

  /** Returns a file URL for a TS source the default resolver cannot find, or null. */
  resolve(specifier, parentURL) {
    let base = null;
    if (specifier.startsWith('@pkg/')) base = path.join(this.packageRoot, specifier.slice('@pkg/'.length));
    else if ((specifier.startsWith('./') || specifier.startsWith('../')) && parentURL?.startsWith('file:')) {
      base = path.resolve(path.dirname(fileURLToPath(parentURL)), specifier);
    }
    if (!base) return null;
    for (const candidate of [base, `${ base }.ts`, `${ base }.mts`, `${ base }.js`, path.join(base, 'index.ts')]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) return pathToFileURL(candidate).href;
    }
    return null;
  }
}

const resolver = new TsSourceResolver(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));

export async function resolve(specifier, context, nextResolve) {
  const found = resolver.resolve(specifier, context.parentURL);
  return found ? nextResolve(found, context) : nextResolve(specifier, context);
}
