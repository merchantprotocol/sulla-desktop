// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export declare const TEST_IMAGE_NODE_OPTIONS: string;

export declare class DerivedVaultTestImage {
  tag(commitSha: string, namePrefix: string): string;
  renderDockerfile(baseImageRef: string): string;
  prepareContext(contextPath: string, baseImageRef: string, sourceDirectory: string): Promise<string>;
}
