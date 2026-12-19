// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Which files in a local artifact folder go into a marketplace bundle.
 *
 * Shared by the zipper and the manifest builder so `manifest.bundle.files`
 * always matches the zip. Excludes secrets, VCS/OS junk, dependency and
 * cache directories, and the local install marker — publishing must never
 * upload a user's `.env`, `.git`, or `node_modules`.
 */
import * as fs from 'fs';
import * as path from 'path';

class BundleFilePolicy {
  private static readonly EXCLUDED_DIRS_LOWER: readonly string[] = Object.freeze([
    '.git', '.hg', '.svn', 'node_modules', '__pycache__', '.venv', 'venv',
    '.pytest_cache', '.mypy_cache', '.idea', '.vscode',
  ]);
  private static readonly EXCLUDED_FILES_LOWER: readonly string[] = Object.freeze([
    '.ds_store', 'thumbs.db', '.marketplace.json', '.npmrc', '.pypirc', '.netrc',
    'id_rsa', 'id_ed25519',
  ]);
  private static readonly DOT_ENV_RE = /^\.env(\..+)?$/;
  private static readonly ALLOWED_ENV_TEMPLATE_RE = /^\.env\.(example|sample|template)$/;
  private static readonly SENSITIVE_EXT_RE = /\.(pem|key|p12|pfx)$/i;
  private static readonly DB_SIDECAR_RE = /\.db(?:-(?:wal|shm|journal))?$/i;
  private static readonly SQLITE_SIDECAR_RE = /\.sqlite[^/]*$/i;
  private static readonly SSH_KEY_PREFIX_RE = /^(?:id_rsa|id_ed25519)/i;

  isExcluded(name: string, isDir: boolean): boolean {
    const lower = name.toLowerCase();

    if (isDir) return BundleFilePolicy.EXCLUDED_DIRS_LOWER.includes(lower);
    if (BundleFilePolicy.EXCLUDED_FILES_LOWER.includes(lower)) return true;
    // .env, .env.local, .env.production … but keep documented templates.
    if (BundleFilePolicy.DOT_ENV_RE.test(lower) && !BundleFilePolicy.ALLOWED_ENV_TEMPLATE_RE.test(name)) return true;
    if (
      BundleFilePolicy.SENSITIVE_EXT_RE.test(lower) ||
      BundleFilePolicy.DB_SIDECAR_RE.test(lower) ||
      BundleFilePolicy.SQLITE_SIDECAR_RE.test(lower)
    ) {
      return true;
    }
    if (BundleFilePolicy.SSH_KEY_PREFIX_RE.test(lower)) return true;

    return false;
  }

  listFiles(root: string): string[] {
    const out: string[] = [];
    const stack: string[] = [root];

    while (stack.length > 0) {
      const dir = stack.pop()!;
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );

      for (const entry of entries) {
        const full = path.join(dir, entry.name);

        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (!this.isExcluded(entry.name, true)) stack.push(full);
        } else if (entry.isFile() && !this.isExcluded(entry.name, false)) {
          out.push(full);
        }
      }
    }

    return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
}

export function isExcludedFromBundle(name: string, isDir: boolean): boolean {
  return new BundleFilePolicy().isExcluded(name, isDir);
}

/** Absolute paths of every publishable regular file under `root`. Symlinks are skipped. */
export function listBundleFiles(root: string): string[] {
  return new BundleFilePolicy().listFiles(root);
}
