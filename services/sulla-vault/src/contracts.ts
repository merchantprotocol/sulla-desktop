// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Wire contract shared by the local Desktop vault service and trusted callers.
 * Metadata responses never contain credential plaintext. The dedicated
 * agent-credential read response is the sole exception: it is caller- and
 * account-scoped and includes values only when the persisted Vault policy
 * grants full access. Wrapped item keys, user keys, private keys, master
 * material, and refresh tokens never cross this contract.
 */
export * from './contracts/LocalVaultStatusContracts.js';
export * from './contracts/BootstrapContracts.js';
export * from './contracts/HumanSessionContracts.js';
export * from './contracts/BrokerContracts.js';
export * from './contracts/VaultLifecycleContracts.js';
