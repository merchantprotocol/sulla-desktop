// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** VM-side root for append-only shared bare mirrors. */
export const VM_GIT_CACHE_ROOT = '/mnt/data/sulla/runtime/git-cache';

/** Read-only bind mount exposing VM mirrors inside an agent container. */
export const CONTAINER_GIT_CACHE_ROOT = '/opt/sulla/git-cache';
