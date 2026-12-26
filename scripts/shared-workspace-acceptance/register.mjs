// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// `node --import ./register.mjs`: installs the TS source resolver hooks.
import { register } from 'node:module';

register('./tsSourceHooks.mjs', import.meta.url);
