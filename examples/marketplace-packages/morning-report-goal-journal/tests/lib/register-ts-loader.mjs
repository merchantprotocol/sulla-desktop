// SPDX-License-Identifier: GPL-2.0-or-later
// Registers RepoTsResolver so tests can import the REAL sulla-desktop TypeScript
// sources (FilesAppManifestParser, FilesBundleValidator, FilesPublishSanitizer)
// under `node --experimental-transform-types`.
import { register } from 'node:module';

register('./repo-ts-resolver.mjs', import.meta.url);
