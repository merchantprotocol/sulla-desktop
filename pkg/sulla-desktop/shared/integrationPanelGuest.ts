// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** In-memory Electron session reserved for untrusted integration-panel guests. */
export const INTEGRATION_PANEL_GUEST_PARTITION = 'sulla-integration-panel-guest';

/** Marks panel data documents so main-process policy can distinguish them from other HTML guests. */
export const INTEGRATION_PANEL_DATA_URL_MARKER = '#sulla-integration-panel-guest';
