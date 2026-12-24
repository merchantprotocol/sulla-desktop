// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// Test-only: lets plain `node --experimental-transform-types` resolve the
// extensionless relative imports product code uses (bundler-style).
import { register } from 'node:module';
register(new URL('./ts-resolve-hooks.mjs', import.meta.url));
