// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Database } from '../../../../../../services/sulla-vault/src/db';
import { VaultProfileSessionFactory } from '../../../../../../services/sulla-vault/src/profiles/VaultProfileSessionFactory';
import { VaultRepositories } from '../../../../../../services/sulla-vault/src/repositories/VaultRepositories';

/**
 * LocalVaultAuthority takes one VaultRepositories aggregate (its 4th constructor slot).
 * Specs that replace a single repository build the real aggregate over their database
 * and swap only the repositories they fake.
 */
export class VaultRepositoriesWithOverrides {
  static build(database: Database, overrides: Partial<Record<keyof VaultRepositories, unknown>>): VaultRepositories {
    const repositories = new VaultRepositories(new VaultProfileSessionFactory(database, false).legacy());
    return Object.assign(repositories, overrides);
  }
}
