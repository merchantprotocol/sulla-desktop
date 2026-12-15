// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// The PR agent-runtime selector only executes specs under this tree. These imports
// register the synthetic service-level story tests without duplicating their cases.
import '../../../../../../services/sulla-vault/test/credentialManagedLease.spec.js';
import '../../../../../../services/sulla-vault/test/credentialReadCache.spec.js';
import '../../../../../../services/sulla-files/tests/FilesKeyringWarmReadCounter.test.js';
import '../../../../../../services/sulla-vault/test/upstreamRetryGenerationFence.spec.js';
