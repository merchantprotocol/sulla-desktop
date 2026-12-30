// SPDX-License-Identifier: GPL-2.0-or-later
// Module resolver hook used only by the harness.
// - `@pkg/<x>`        -> <repo>/pkg/sulla-desktop/<x>(.ts)
// - extensionless relative imports inside repo .ts files -> <file>.ts
// - bare deps (yaml, zod) imported from repo .ts files -> this harness's node_modules
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

class RepoTsResolver {
  constructor() {
    this.testsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    this.repoRoot = path.resolve(this.testsDir, '..', '..', '..', '..');
    this.desktopRoot = path.join(this.repoRoot, 'pkg', 'sulla-desktop');
    this.harnessParentUrl = pathToFileURL(path.join(this.testsDir, 'package.json')).href;
  }

  withTsExtension(absPath) {
    for (const candidate of [absPath, `${ absPath }.ts`, path.join(absPath, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
  }

  isRepoTs(parentURL) {
    return typeof parentURL === 'string' && parentURL.startsWith('file:') && parentURL.endsWith('.ts');
  }

  async resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@pkg/')) {
      const hit = this.withTsExtension(path.join(this.desktopRoot, specifier.slice('@pkg/'.length)));
      if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true, format: 'module-typescript' };
    }
    if (this.isRepoTs(context.parentURL)) {
      if (specifier.startsWith('.')) {
        const base = path.dirname(fileURLToPath(context.parentURL));
        const hit = this.withTsExtension(path.resolve(base, specifier));
        if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true, format: 'module-typescript' };
      } else if (!specifier.startsWith('node:')) {
        return nextResolve(specifier, { ...context, parentURL: this.harnessParentUrl });
      }
    }
    return nextResolve(specifier, context);
  }
}

const resolver = new RepoTsResolver();

export async function resolve(specifier, context, nextResolve) {
  return resolver.resolve(specifier, context, nextResolve);
}
